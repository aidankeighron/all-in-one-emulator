//! Entry point for `virtualpad-daemon`.
//!
//! Initializes SDL2 game controller and sensor subsystems, creates four persistent
//! virtual gamepad slots, launches the dual WebSocket/TCP-ndjson control server and
//! DSU/Cemuhook UDP motion server on a Tokio runtime, and runs the main ~1ms input loop.

mod config;
mod dsu;
mod protocol;
mod router;
mod virtual_device;
mod ws;

use std::collections::{HashMap, HashSet};
use std::error::Error;
use std::ffi::CStr;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use clap::Parser;
use log::{debug, error, info, warn};
use sdl2::controller::GameController;
use sdl2::event::Event;
use sdl2::joystick::PowerLevel;
use tokio::runtime::{Builder as RuntimeBuilder, Runtime};

use crate::config::{BatteryLevel, ConnectionType, DaemonConfig, SLOT_COUNT};
use crate::dsu::DsuState;
use crate::protocol::{DaemonCommand, DaemonEvent};
use crate::router::{ControllerDescriptor, InputRouter, SensorType};
use crate::ws::WsServer;

const RUMBLE_KEEPALIVE_INTERVAL: Duration = Duration::from_millis(1000);
const MICROSOFT_XBOX360_VENDOR_ID: u16 = 0x045E;
const MICROSOFT_XBOX360_PRODUCT_ID: u16 = 0x028E;

// Gamepad layouts for devices SDL only knows as plain joysticks (Windows GUIDs).
// Logitech G29: steering is the left stick, throttle/brake pedals are RT/LT. The pedals rest at the
// axis maximum, hence the inverted ("~") bindings.
const EXTRA_CONTROLLER_MAPPINGS: &[&str] = &[
    "030000006d0400004fc2000000000000,Logitech G29 Racing Wheel,a:b0,b:b2,x:b1,y:b3,back:b8,start:b9,guide:b24,leftshoulder:b5,rightshoulder:b4,leftstick:b11,rightstick:b10,dpup:h0.1,dpright:h0.2,dpdown:h0.4,dpleft:h0.8,leftx:a0,righttrigger:a1~,lefttrigger:a2~,platform:Windows,",
];

#[cfg(target_os = "windows")]
const CM_CR_SUCCESS: u32 = 0x0000_0000;
#[cfg(target_os = "windows")]
const CM_LOCATE_DEVNODE_NORMAL_FLAG: u32 = 0x0000_0000;
#[cfg(target_os = "windows")]
const CM_DRP_DEVICEDESC_PROPERTY: u32 = 0x0000_0001;
#[cfg(target_os = "windows")]
const CM_DRP_SERVICE_PROPERTY: u32 = 0x0000_0005;
#[cfg(target_os = "windows")]
const CM_DRP_MFG_PROPERTY: u32 = 0x0000_000C;

#[cfg(target_os = "windows")]
#[link(name = "winmm")]
extern "system" {
    fn timeBeginPeriod(u_period: u32) -> u32;
    fn timeEndPeriod(u_period: u32) -> u32;
}

#[cfg(target_os = "windows")]
#[link(name = "cfgmgr32")]
extern "system" {
    fn CM_Locate_DevNodeW(pdnDevInst: *mut u32, pDeviceID: *const u16, ulFlags: u32) -> u32;
    fn CM_Get_Parent(pdnDevInst: *mut u32, dnDevInst: u32, ulFlags: u32) -> u32;
    fn CM_Get_Device_IDW(dnDevInst: u32, Buffer: *mut u16, BufferLen: u32, ulFlags: u32) -> u32;
    fn CM_Get_DevNode_Registry_PropertyW(
        dnDevInst: u32,
        ulProperty: u32,
        pulRegDataType: *mut u32,
        Buffer: *mut std::ffi::c_void,
        pulLength: *mut u32,
        ulFlags: u32,
    ) -> u32;
}

/// RAII guard enabling 1ms multimedia timer resolution on Windows for tight poll sleeps.
#[cfg(target_os = "windows")]
struct TimerResolutionGuard {
    period_ms: u32,
}

#[cfg(target_os = "windows")]
impl TimerResolutionGuard {
    fn acquire(period_ms: u32) -> Self {
        unsafe {
            timeBeginPeriod(period_ms);
        }
        Self { period_ms }
    }
}

#[cfg(target_os = "windows")]
impl Drop for TimerResolutionGuard {
    fn drop(&mut self) {
        unsafe {
            timeEndPeriod(self.period_ms);
        }
    }
}

/// Queued rumble command forwarded from a virtual slot back to a physical controller.
#[derive(Debug, Clone, Copy)]
struct PendingRumble {
    slot_index: usize,
    low_freq: u16,
    high_freq: u16,
    duration_ms: u32,
}

/// Owns the SDL2 context, game controller and sensor subsystems, event pump, and open handles.
///
/// SDL2 types are `!Send` and must remain on the main thread for the lifetime of the daemon.
struct SdlControllerHost {
    _sdl_context: sdl2::Sdl,
    game_controller_subsystem: sdl2::GameControllerSubsystem,
    event_pump: sdl2::EventPump,
    open_controllers: HashMap<u32, GameController>,
    instance_to_id: HashMap<u32, String>,
    id_to_instance: HashMap<String, u32>,
    last_sensors: HashMap<u32, ([f32; 3], [f32; 3])>,
    last_player_indices: HashMap<u32, i32>,
    last_rumbles: HashMap<u32, (u16, u16, Instant)>,
    /// SDL instance ids already identified as this daemon's own virtual pads (never opened, decided once).
    ignored_instances: HashSet<u32>,
}

impl SdlControllerHost {
    /// Configures SDL2 hints and initializes the GameController and Sensor subsystems.
    fn new() -> Result<Self, String> {
        configure_sdl_hints();

        let sdl_context = sdl2::init()?;
        let game_controller_subsystem = sdl_context.game_controller()?;
        game_controller_subsystem.set_event_state(true);

        // Must be added before enumeration, or these devices are skipped as non-game-controllers
        for mapping in EXTRA_CONTROLLER_MAPPINGS {
            if let Err(error) = game_controller_subsystem.add_mapping(mapping) {
                warn!("Failed to add controller mapping '{}': {}", mapping, error);
            }
        }

        unsafe {
            sdl2::sys::SDL_InitSubSystem(sdl2::sys::SDL_INIT_SENSOR);
        }
        let event_pump = sdl_context.event_pump()?;

        info!("Initialized SDL2 GameController and Sensor subsystems");

        Ok(Self {
            _sdl_context: sdl_context,
            game_controller_subsystem,
            event_pump,
            open_controllers: HashMap::new(),
            instance_to_id: HashMap::new(),
            id_to_instance: HashMap::new(),
            last_sensors: HashMap::new(),
            last_player_indices: HashMap::new(),
            last_rumbles: HashMap::new(),
            ignored_instances: HashSet::new(),
        })
    }

    /// Enumerates and opens all game controllers already attached when the daemon starts.
    fn open_existing_controllers(
        &mut self,
        router: &mut InputRouter,
        ws_server: &WsServer,
        dsu_state: &DsuState,
    ) -> Result<(), String> {
        let joystick_count = self.game_controller_subsystem.num_joysticks()?;

        for device_index in 0..joystick_count {
            if self.game_controller_subsystem.is_game_controller(device_index) {
                self.handle_device_added(device_index, router, ws_server, dsu_state);
            }
        }

        let combine_events = router.auto_combine_unpaired_joycons();
        if !combine_events.is_empty() {
            Self::sync_player_indices(
                router,
                &self.id_to_instance,
                &mut self.last_player_indices,
            );
            Self::broadcast_events(ws_server, combine_events);
            Self::sync_dsu_slots(router, dsu_state);
        }

        Ok(())
    }

    /// Reads the platform device path reported by SDL2 before opening `device_index`.
    fn read_controller_path_for_index(device_index: u32) -> Option<String> {
        unsafe {
            let raw_path = sdl2::sys::SDL_GameControllerPathForIndex(
                device_index as std::os::raw::c_int,
            );
            if raw_path.is_null() {
                return None;
            }
            CStr::from_ptr(raw_path).to_str().ok().map(str::to_owned)
        }
    }

    /// Reads the platform device path reported by SDL2 for an opened `instance_id`.
    fn read_controller_path(instance_id: u32) -> Option<String> {
        unsafe {
            let raw_controller = sdl2::sys::SDL_GameControllerFromInstanceID(
                instance_id as sdl2::sys::SDL_JoystickID,
            );
            if raw_controller.is_null() {
                return None;
            }
            let raw_path = sdl2::sys::SDL_GameControllerPath(raw_controller);
            if raw_path.is_null() {
                return None;
            }
            CStr::from_ptr(raw_path).to_str().ok().map(str::to_owned)
        }
    }

    /// Reads the SDL joystick (device) name for `device_index` before opening it. Unlike the controller name,
    /// which comes from the mapping ("Xbox 360 Controller"), this is the device's own name ("Virtual Pad 1").
    fn read_joystick_name_for_index(device_index: u32) -> String {
        unsafe {
            let raw_name = sdl2::sys::SDL_JoystickNameForIndex(device_index as std::os::raw::c_int);
            if raw_name.is_null() {
                return String::new();
            }
            CStr::from_ptr(raw_name).to_string_lossy().into_owned()
        }
    }

    /// Opens a newly connected SDL2 game controller (excluding Wii Remotes and this daemon's own virtual slots).
    ///
    /// `device_index` is an SDL *device index* (what `SDL_CONTROLLERDEVICEADDED` carries), not an instance id.
    /// Everything needed to decide whether to open the device is read by index first, so the daemon's own
    /// virtual pads are never opened at all.
    fn handle_device_added(
        &mut self,
        device_index: u32,
        router: &mut InputRouter,
        ws_server: &WsServer,
        dsu_state: &DsuState,
    ) {
        if !self.game_controller_subsystem.is_game_controller(device_index) {
            debug!("Ignoring non-game-controller joystick at index {}", device_index);
            return;
        }

        // SDL also sends an "added" event for every controller present at start, which open_existing_controllers()
        // has handled already: skip anything already open (or already identified as ours) without reopening it.
        let instance_id = unsafe {
            sdl2::sys::SDL_JoystickGetDeviceInstanceID(device_index as std::os::raw::c_int)
        };
        if instance_id >= 0 {
            let instance_id = instance_id as u32;
            if self.open_controllers.contains_key(&instance_id) || self.ignored_instances.contains(&instance_id) {
                return;
            }
        }

        let (vendor_id, product_id) = unsafe {
            let index = device_index as std::os::raw::c_int;
            (
                sdl2::sys::SDL_JoystickGetDeviceVendor(index),
                sdl2::sys::SDL_JoystickGetDeviceProduct(index),
            )
        };
        let joystick_name = Self::read_joystick_name_for_index(device_index);
        let pre_open_path = Self::read_controller_path_for_index(device_index);
        // The PnP walk is only needed for devices that look like our virtual Xbox 360 pads
        let vigem_ancestry = if is_virtual_x360_ids(vendor_id, product_id) {
            pre_open_path.as_deref().and_then(is_vigem_pnp_path)
        }
        else {
            None
        };
        if let Some(reason) = own_virtual_pad_reason(
            vendor_id,
            product_id,
            &joystick_name,
            pre_open_path.as_deref(),
            &router.own_device_identifiers(),
            &router.owned_xinput_indices(),
            vigem_ancestry,
        ) {
            info!(
                "Ignoring daemon's own virtual controller '{}' at index {} ({}; path={:?})",
                joystick_name, device_index, reason, pre_open_path
            );
            if instance_id >= 0 {
                self.ignored_instances.insert(instance_id as u32);
            }
            return;
        }
        if is_virtual_x360_ids(vendor_id, product_id) {
            // A real pad with the same ids as our virtual ones (a wired Xbox 360 pad or one of its many clones).
            // It used to be dropped here by an SDL player-index guess; say clearly that it is kept.
            if cfg!(target_os = "windows") && vigem_ancestry.is_none() {
                warn!(
                    "Controller '{}' at index {} has the virtual pads' ids {:04x}:{:04x} and its PnP parents could not be read (path={:?}); treating it as a physical controller",
                    joystick_name, device_index, vendor_id, product_id, pre_open_path
                );
            }
            else {
                info!(
                    "Controller '{}' at index {} shares the virtual pads' ids {:04x}:{:04x} but is a physical device (path={:?}); opening it",
                    joystick_name, device_index, vendor_id, product_id, pre_open_path
                );
            }
        }

        let controller = match self.game_controller_subsystem.open(device_index) {
            Ok(controller) => controller,
            Err(error_value) => {
                error!(
                    "Failed to open game controller at device index {}: {}",
                    device_index, error_value
                );
                return;
            }
        };

        let instance_id = controller.instance_id();
        let controller_name = controller.name();
        let (vendor_id, product_id) = Self::controller_ids(instance_id);
        let device_path = Self::read_controller_path(instance_id).or(pre_open_path);

        if InputRouter::is_excluded_wiimote(vendor_id, product_id, &controller_name) {
            info!(
                "Leaving real Wii Remote '{}' untouched for Dolphin passthrough",
                controller_name
            );
            return;
        }

        if self.open_controllers.contains_key(&instance_id) {
            debug!(
                "Controller '{}' (instance {}) is already open",
                controller_name, instance_id
            );
            return;
        }

        let (has_accelerometer, has_gyro) =
            Self::enable_controller_sensors(instance_id, &controller_name);
        let battery_level = Self::read_battery_level(instance_id);
        let connection_type = Self::read_connection_type(instance_id);
        let stable_id = self.build_stable_id(
            instance_id,
            vendor_id,
            product_id,
            &controller_name,
            device_path.as_deref(),
        );

        let descriptor = ControllerDescriptor {
            id: stable_id.clone(),
            name: controller_name.clone(),
            vendor_id,
            product_id,
            kind: None,
            has_gyro,
            has_accelerometer,
            battery_level,
            connection_type,
        };

        let mut events = router.handle_controller_added(descriptor);
        self.open_controllers.insert(instance_id, controller);
        self.instance_to_id.insert(instance_id, stable_id.clone());
        self.id_to_instance.insert(stable_id.clone(), instance_id);

        let mut combine_events = router.auto_combine_unpaired_joycons();
        events.append(&mut combine_events);

        Self::sync_player_indices(router, &self.id_to_instance, &mut self.last_player_indices);
        Self::broadcast_events(ws_server, events);
        Self::sync_dsu_slots(router, dsu_state);

        info!(
            "Connected controller '{}' (id={}, vid={:04x}, pid={:04x}, slot={:?})",
            controller_name,
            stable_id,
            vendor_id,
            product_id,
            router.slot_for_controller(&stable_id)
        );
    }

    /// Removes a disconnected SDL2 game controller while keeping its virtual slot alive.
    fn handle_device_removed(
        &mut self,
        instance_id: u32,
        router: &mut InputRouter,
        ws_server: &WsServer,
        dsu_state: &DsuState,
    ) {
        self.ignored_instances.remove(&instance_id);
        if let Some(controller) = self.open_controllers.remove(&instance_id) {
            let controller_name = controller.name();
            self.last_sensors.remove(&instance_id);
            self.last_player_indices.remove(&instance_id);
            self.last_rumbles.remove(&instance_id);
            if let Some(stable_id) = self.instance_to_id.remove(&instance_id) {
                self.id_to_instance.remove(&stable_id);
                let events = router.handle_controller_removed(&stable_id);
                Self::broadcast_events(ws_server, events);
                Self::sync_dsu_slots(router, dsu_state);
                info!(
                    "Disconnected controller '{}' (id={})",
                    controller_name, stable_id
                );
            }
        }
    }

    /// Reads sensor data for every open controller and forwards updates only when changed.
    fn poll_sensors(&mut self, router: &mut InputRouter, dsu_state: &DsuState) {
        let timestamp_us = current_timestamp_us();
        let controller_ids: Vec<(u32, String)> = self
            .open_controllers
            .keys()
            .filter_map(|&instance_id| {
                self.instance_to_id
                    .get(&instance_id)
                    .map(|stable_id| (instance_id, stable_id.clone()))
            })
            .collect();

        for (instance_id, stable_id) in controller_ids {
            unsafe {
                let raw_controller = sdl2::sys::SDL_GameControllerFromInstanceID(
                    instance_id as sdl2::sys::SDL_JoystickID,
                );
                if raw_controller.is_null() {
                    continue;
                }

                let (prev_accel, prev_gyro) = self
                    .last_sensors
                    .get(&instance_id)
                    .copied()
                    .unwrap_or(([f32::NAN; 3], [f32::NAN; 3]));
                let mut next_accel = prev_accel;
                let mut next_gyro = prev_gyro;
                let mut latest_motion = None;

                let mut accel = [0.0f32; 3];
                if sdl2::sys::SDL_GameControllerIsSensorEnabled(
                    raw_controller,
                    sdl2::sys::SDL_SensorType::SDL_SENSOR_ACCEL,
                ) == sdl2::sys::SDL_bool::SDL_TRUE
                    && sdl2::sys::SDL_GameControllerGetSensorData(
                        raw_controller,
                        sdl2::sys::SDL_SensorType::SDL_SENSOR_ACCEL,
                        accel.as_mut_ptr(),
                        3,
                    ) == 0
                    && accel != prev_accel
                {
                    next_accel = accel;
                    latest_motion = router.handle_sensor(
                        &stable_id,
                        SensorType::Accelerometer,
                        accel,
                        timestamp_us,
                    );
                }

                let mut gyro = [0.0f32; 3];
                if sdl2::sys::SDL_GameControllerIsSensorEnabled(
                    raw_controller,
                    sdl2::sys::SDL_SensorType::SDL_SENSOR_GYRO,
                ) == sdl2::sys::SDL_bool::SDL_TRUE
                    && sdl2::sys::SDL_GameControllerGetSensorData(
                        raw_controller,
                        sdl2::sys::SDL_SensorType::SDL_SENSOR_GYRO,
                        gyro.as_mut_ptr(),
                        3,
                    ) == 0
                    && gyro != prev_gyro
                {
                    next_gyro = gyro;
                    if let Some(updated) = router.handle_sensor(
                        &stable_id,
                        SensorType::Gyroscope,
                        gyro,
                        timestamp_us,
                    ) {
                        latest_motion = Some(updated);
                    }
                }

                if let Some((slot, motion)) = latest_motion {
                    self.last_sensors.insert(instance_id, (next_accel, next_gyro));
                    dsu_state.update_motion(slot, motion);
                }
            }
        }
    }

    /// Polls SDL battery status for all open controllers and emits updates on change.
    fn poll_batteries(&self, router: &mut InputRouter, ws_server: &WsServer) {
        for (&instance_id, _) in &self.open_controllers {
            let Some(stable_id) = self.instance_to_id.get(&instance_id) else {
                continue;
            };
            if let Some(level) = Self::read_battery_level(instance_id) {
                if let Some(event) = router.update_battery(stable_id, level) {
                    Self::broadcast_events(ws_server, vec![event]);
                }
            }
        }
    }

    /// Applies coalesced rumble updates while suppressing duplicate writes over Bluetooth.
    fn flush_rumble(&mut self, router: &InputRouter, pending_rumbles: &[PendingRumble]) {
        let mut latest_by_slot: [Option<PendingRumble>; SLOT_COUNT] = [None; SLOT_COUNT];
        for &rumble in pending_rumbles {
            if rumble.slot_index < SLOT_COUNT {
                latest_by_slot[rumble.slot_index] = Some(rumble);
            }
        }

        let now = Instant::now();
        for rumble in latest_by_slot.into_iter().flatten() {
            for controller_id in router.ids_in_slot(rumble.slot_index) {
                let Some(&instance_id) = self.id_to_instance.get(&controller_id) else {
                    continue;
                };
                let should_send = match self.last_rumbles.get(&instance_id) {
                    Some(&(prev_low, prev_high, prev_at))
                        if prev_low == rumble.low_freq && prev_high == rumble.high_freq =>
                    {
                        (rumble.low_freq != 0 || rumble.high_freq != 0)
                            && now.duration_since(prev_at) >= RUMBLE_KEEPALIVE_INTERVAL
                    }
                    _ => true,
                };
                if !should_send {
                    continue;
                }
                if let Some(controller) = self.open_controllers.get_mut(&instance_id) {
                    let _ = controller.set_rumble(
                        rumble.low_freq,
                        rumble.high_freq,
                        rumble.duration_ms,
                    );
                    self.last_rumbles
                        .insert(instance_id, (rumble.low_freq, rumble.high_freq, now));
                }
            }
        }
    }

    /// Updates SDL player LEDs only when a controller's slot assignment changed.
    fn sync_player_indices(
        router: &InputRouter,
        id_to_instance: &HashMap<String, u32>,
        last_player_indices: &mut HashMap<u32, i32>,
    ) {
        for (stable_id, &instance_id) in id_to_instance {
            let player_index = router
                .slot_for_controller(stable_id)
                .map(|slot| slot as i32)
                .unwrap_or(-1);
            if last_player_indices.get(&instance_id).copied() == Some(player_index) {
                continue;
            }
            unsafe {
                let raw_controller = sdl2::sys::SDL_GameControllerFromInstanceID(
                    instance_id as sdl2::sys::SDL_JoystickID,
                );
                if !raw_controller.is_null() {
                    sdl2::sys::SDL_GameControllerSetPlayerIndex(raw_controller, player_index);
                    last_player_indices.insert(instance_id, player_index);
                }
            }
        }
    }

    /// Syncs DSU slot metadata for all 4 virtual slots.
    fn sync_dsu_slots(router: &InputRouter, dsu_state: &DsuState) {
        for slot_index in 0..SLOT_COUNT {
            dsu_state.update_slot_info(slot_index as u8, router.dsu_slot_info(slot_index));
        }
    }

    /// Broadcasts a batch of daemon events over IPC (ignoring no-receiver conditions).
    fn broadcast_events(ws_server: &WsServer, events: Vec<DaemonEvent>) {
        for event in events {
            if let Err(error) = ws_server.broadcast(event) {
                if !error.is_no_receivers() {
                    warn!("IPC broadcast error: {}", error);
                }
            }
        }
    }

    /// Builds a controller ID that remains stable across reconnects: the serial number when SDL has one
    /// (Bluetooth / HIDAPI pads), else the device path (wired XInput pads have no serial; their path is stable
    /// per USB port), else the SDL instance id. A second live device that would get an id already in use
    /// (clones sharing a serial) gets the instance id appended, so two pads never collapse into one.
    fn build_stable_id(
        &self,
        instance_id: u32,
        vendor_id: u16,
        product_id: u16,
        name: &str,
        device_path: Option<&str>,
    ) -> String {
        let serial = unsafe {
            let raw_controller = sdl2::sys::SDL_GameControllerFromInstanceID(
                instance_id as sdl2::sys::SDL_JoystickID,
            );
            if raw_controller.is_null() {
                None
            }
            else {
                let serial_ptr = sdl2::sys::SDL_GameControllerGetSerial(raw_controller);
                if serial_ptr.is_null() {
                    None
                }
                else {
                    Some(CStr::from_ptr(serial_ptr).to_string_lossy().into_owned())
                }
            }
        };
        let candidate =
            compose_stable_id(vendor_id, product_id, serial.as_deref(), device_path, name, instance_id);
        match self.id_to_instance.get(&candidate) {
            Some(&other) if other != instance_id && self.open_controllers.contains_key(&other) => {
                warn!(
                    "Controller id {} is already used by instance {}; using a per-instance id for instance {}",
                    candidate, other, instance_id
                );
                format!("{candidate}#{instance_id}")
            }
            _ => candidate,
        }
    }

    /// Queries USB/Bluetooth vendor and product IDs for an SDL controller instance.
    fn controller_ids(instance_id: u32) -> (u16, u16) {
        unsafe {
            let raw_controller = sdl2::sys::SDL_GameControllerFromInstanceID(
                instance_id as sdl2::sys::SDL_JoystickID,
            );
            if raw_controller.is_null() {
                return (0, 0);
            }
            let vendor = sdl2::sys::SDL_GameControllerGetVendor(raw_controller);
            let product = sdl2::sys::SDL_GameControllerGetProduct(raw_controller);
            (vendor, product)
        }
    }

    /// Enables accelerometer and gyroscope sensors when present and returns `(has_accel, has_gyro)`.
    fn enable_controller_sensors(instance_id: u32, controller_name: &str) -> (bool, bool) {
        unsafe {
            let raw_controller = sdl2::sys::SDL_GameControllerFromInstanceID(
                instance_id as sdl2::sys::SDL_JoystickID,
            );
            if raw_controller.is_null() {
                return (false, false);
            }

            let accel = Self::try_enable_sensor(
                raw_controller,
                sdl2::sys::SDL_SensorType::SDL_SENSOR_ACCEL,
                "accelerometer",
                controller_name,
            );
            let gyro = Self::try_enable_sensor(
                raw_controller,
                sdl2::sys::SDL_SensorType::SDL_SENSOR_GYRO,
                "gyroscope",
                controller_name,
            );
            (accel, gyro)
        }
    }

    unsafe fn try_enable_sensor(
        raw_controller: *mut sdl2::sys::SDL_GameController,
        sensor_type: sdl2::sys::SDL_SensorType,
        sensor_label: &str,
        controller_name: &str,
    ) -> bool {
        if sdl2::sys::SDL_GameControllerHasSensor(raw_controller, sensor_type)
            != sdl2::sys::SDL_bool::SDL_TRUE
        {
            return false;
        }
        let result = sdl2::sys::SDL_GameControllerSetSensorEnabled(
            raw_controller,
            sensor_type,
            sdl2::sys::SDL_bool::SDL_TRUE,
        );
        if result == 0 {
            debug!("Enabled {} on '{}'", sensor_label, controller_name);
            true
        }
        else {
            warn!("Failed to enable {} on '{}'", sensor_label, controller_name);
            false
        }
    }

    /// Reads current battery level from the underlying SDL joystick.
    fn read_battery_level(instance_id: u32) -> Option<BatteryLevel> {
        unsafe {
            let raw_controller = sdl2::sys::SDL_GameControllerFromInstanceID(
                instance_id as sdl2::sys::SDL_JoystickID,
            );
            if raw_controller.is_null() {
                return None;
            }
            let raw_joystick = sdl2::sys::SDL_GameControllerGetJoystick(raw_controller);
            if raw_joystick.is_null() {
                return None;
            }
            let power = sdl2::sys::SDL_JoystickCurrentPowerLevel(raw_joystick);
            let level = match power {
                sdl2::sys::SDL_JoystickPowerLevel::SDL_JOYSTICK_POWER_EMPTY => BatteryLevel::Empty,
                sdl2::sys::SDL_JoystickPowerLevel::SDL_JOYSTICK_POWER_LOW => BatteryLevel::Low,
                sdl2::sys::SDL_JoystickPowerLevel::SDL_JOYSTICK_POWER_MEDIUM => {
                    BatteryLevel::Medium
                }
                sdl2::sys::SDL_JoystickPowerLevel::SDL_JOYSTICK_POWER_FULL => BatteryLevel::Full,
                sdl2::sys::SDL_JoystickPowerLevel::SDL_JOYSTICK_POWER_WIRED => BatteryLevel::Wired,
                _ => return None,
            };
            let _ = PowerLevel::Unknown;
            Some(level)
        }
    }

    /// Reads transport connection type from SDL controller metadata.
    fn read_connection_type(instance_id: u32) -> ConnectionType {
        unsafe {
            let raw_controller = sdl2::sys::SDL_GameControllerFromInstanceID(
                instance_id as sdl2::sys::SDL_JoystickID,
            );
            if raw_controller.is_null() {
                return ConnectionType::Unknown;
            }
            let raw_joystick = sdl2::sys::SDL_GameControllerGetJoystick(raw_controller);
            if raw_joystick.is_null() {
                return ConnectionType::Unknown;
            }
            let power = sdl2::sys::SDL_JoystickCurrentPowerLevel(raw_joystick);
            if power == sdl2::sys::SDL_JoystickPowerLevel::SDL_JOYSTICK_POWER_WIRED {
                ConnectionType::Usb
            }
            else if matches!(
                power,
                sdl2::sys::SDL_JoystickPowerLevel::SDL_JOYSTICK_POWER_EMPTY
                    | sdl2::sys::SDL_JoystickPowerLevel::SDL_JOYSTICK_POWER_LOW
                    | sdl2::sys::SDL_JoystickPowerLevel::SDL_JOYSTICK_POWER_MEDIUM
                    | sdl2::sys::SDL_JoystickPowerLevel::SDL_JOYSTICK_POWER_FULL
            ) {
                ConnectionType::Bluetooth
            }
            else {
                ConnectionType::Unknown
            }
        }
    }
}

/// Returns current UNIX epoch timestamp in microseconds for DSU motion packets.
fn current_timestamp_us() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_micros() as u64)
        .unwrap_or(0)
}

/// `true` for the vendor/product ids our virtual pads use (Microsoft Xbox 360 wired: 045e:028e).
/// Many *real* wired pads (genuine and clones) use exactly the same ids, so this alone proves nothing.
fn is_virtual_x360_ids(vendor_id: u16, product_id: u16) -> bool {
    vendor_id == MICROSOFT_XBOX360_VENDOR_ID && product_id == MICROSOFT_XBOX360_PRODUCT_ID
}

/// Parses SDL's XInput-driver device path (`"XInput#N"`) into the XInput user index `N`.
fn parse_xinput_driver_path(device_path: &str) -> Option<u32> {
    let rest = device_path.trim().strip_prefix("XInput#")?;
    rest.parse::<u32>().ok().filter(|index| *index < 4)
}

/// Decides whether an SDL device is one of this daemon's own virtual pads, from positive evidence only.
/// Returns the reason when it is, `None` when it must be treated as a physical controller.
///
/// Evidence, strongest first:
/// - its device path is one of our virtual devices' paths (Linux uinput `/dev/input/eventN`);
/// - (045e:028e only) its device name is our uinput name `Virtual Pad N`;
/// - (045e:028e only) its Windows PnP ancestry is ViGEmBus (`vigem_ancestry == Some(true)`);
/// - (045e:028e only) SDL's XInput driver serves it (path `XInput#N`) and `N` is an XInput slot a ViGEm pad owns.
///
/// What is *not* evidence: SDL's player index. The previous code compared it with the ViGEm-owned XInput
/// slots, but SDL hands out player indices itself (first free number, 0..), unrelated to XInput slots for the
/// RAWINPUT driver that serves XInput pads here. With four virtual pads owning XInput slots 0-3, a real wired
/// 045e:028e pad got player index 0-3 at start-up or on any replug and was silently ignored: it did nothing.
fn own_virtual_pad_reason(
    vendor_id: u16,
    product_id: u16,
    joystick_name: &str,
    device_path: Option<&str>,
    own_device_paths: &HashSet<String>,
    owned_xinput_indices: &HashSet<u32>,
    vigem_ancestry: Option<bool>,
) -> Option<&'static str> {
    if let Some(path) = device_path {
        let path = path.trim();
        if !path.is_empty() && own_device_paths.iter().any(|own| own.eq_ignore_ascii_case(path)) {
            return Some("device path is one of the virtual slots");
        }
    }
    if !is_virtual_x360_ids(vendor_id, product_id) {
        return None;
    }
    if joystick_name.starts_with("Virtual Pad ") {
        return Some("device name is a virtual slot's name");
    }
    if vigem_ancestry == Some(true) {
        return Some("PnP parent is the ViGEmBus driver");
    }
    if let Some(user_index) = device_path.and_then(parse_xinput_driver_path) {
        if owned_xinput_indices.contains(&user_index) {
            return Some("XInput slot owned by a ViGEm virtual pad");
        }
    }
    None
}

/// 64-bit FNV-1a, a small stable hash (the std hasher is not guaranteed stable across Rust releases).
fn fnv1a64(text: &str) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in text.bytes() {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

/// Composes a controller id: `vid:pid:serial`, else `path:vid:pid:<hash of the device path>`, else the
/// per-connection `sdl:vid:pid:name:instance` (the only form that changes on every reconnect).
fn compose_stable_id(
    vendor_id: u16,
    product_id: u16,
    serial: Option<&str>,
    device_path: Option<&str>,
    name: &str,
    instance_id: u32,
) -> String {
    if let Some(serial) = serial.map(str::trim).filter(|value| !value.is_empty()) {
        return format!("{vendor_id:04x}:{product_id:04x}:{serial}");
    }
    if let Some(path) = device_path.map(str::trim).filter(|value| !value.is_empty()) {
        return format!(
            "path:{vendor_id:04x}:{product_id:04x}:{:016x}",
            fnv1a64(&path.to_ascii_lowercase())
        );
    }
    format!("sdl:{vendor_id:04x}:{product_id:04x}:{name}:{instance_id}")
}

/// Converts a Windows SDL device interface path into a PnP device instance ID.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn extract_pnp_instance_id_from_sdl_path(device_path: &str) -> Option<String> {
    let trimmed = device_path.trim().trim_end_matches('\0');
    if trimmed.is_empty() {
        return None;
    }

    let without_prefix = trimmed
        .strip_prefix("\\\\?\\")
        .or_else(|| trimmed.strip_prefix("\\\\.\\"))
        .unwrap_or(trimmed);

    let without_guid = without_prefix
        .split("#{")
        .next()
        .unwrap_or(without_prefix)
        .trim_end_matches('#');

    let instance_id = without_guid.replace('#', "\\");
    // A PnP instance id has at least three parts, ENUMERATOR\DEVICE-ID\INSTANCE (SDL's XInput driver uses "XInput#N")
    if instance_id.split('\\').filter(|part| !part.is_empty()).count() < 3 {
        return None;
    }

    Some(instance_id)
}

/// Evaluates PnP devnode identifiers and registry metadata for ViGEmBus ancestry.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn is_vigem_devnode_metadata(
    device_id: Option<&str>,
    service: Option<&str>,
    manufacturer: Option<&str>,
    description: Option<&str>,
) -> bool {
    if let Some(id_value) = device_id {
        if id_value.to_ascii_uppercase().contains("VIGEM") {
            return true;
        }
    }
    if let Some(service_value) = service {
        if service_value.to_ascii_lowercase().contains("vigembus") {
            return true;
        }
    }
    if let Some(manufacturer_value) = manufacturer {
        if manufacturer_value.to_ascii_lowercase().contains("nefarius") {
            return true;
        }
    }
    if let Some(description_value) = description {
        // ViGEmBus describes itself as "Nefarius Virtual Gamepad Emulation Bus". A bare "virtual gamepad" is not
        // enough: other drivers use those words too, and a false match here hides a real controller.
        let lower = description_value.to_ascii_lowercase();
        if lower.contains("vigem") || lower.contains("virtual gamepad emulation") {
            return true;
        }
    }
    false
}

/// Queries the PnP device ID string for `devinst`.
#[cfg(target_os = "windows")]
fn read_devnode_device_id(devinst: u32) -> Option<String> {
    let mut buffer = [0u16; 512];
    let result = unsafe { CM_Get_Device_IDW(devinst, buffer.as_mut_ptr(), buffer.len() as u32, 0) };
    if result != CM_CR_SUCCESS {
        return None;
    }
    let nul_pos = buffer.iter().position(|&ch| ch == 0).unwrap_or(buffer.len());
    Some(String::from_utf16_lossy(&buffer[..nul_pos]))
}

/// Queries a UTF-16 registry string property (`CM_DRP_*`) for `devinst`.
#[cfg(target_os = "windows")]
fn read_devnode_string_property(devinst: u32, property: u32) -> Option<String> {
    let mut buffer = [0u16; 512];
    let mut byte_length = (buffer.len() * std::mem::size_of::<u16>()) as u32;
    let result = unsafe {
        CM_Get_DevNode_Registry_PropertyW(
            devinst,
            property,
            std::ptr::null_mut(),
            buffer.as_mut_ptr() as *mut std::ffi::c_void,
            &mut byte_length,
            0,
        )
    };
    if result != CM_CR_SUCCESS {
        return None;
    }
    let max_chars = (byte_length as usize / std::mem::size_of::<u16>()).min(buffer.len());
    let nul_pos = buffer[..max_chars]
        .iter()
        .position(|&ch| ch == 0)
        .unwrap_or(max_chars);
    Some(String::from_utf16_lossy(&buffer[..nul_pos]))
}

/// Walks Windows PnP parent devnodes to determine whether `device_path` belongs to ViGEmBus.
/// `Some(true)`: a ViGEmBus devnode is an ancestor. `Some(false)`: the device was found and none is.
/// `None`: the path is not a PnP device path or the device could not be located (unknown).
#[cfg(target_os = "windows")]
fn is_vigem_pnp_path(device_path: &str) -> Option<bool> {
    let instance_id = extract_pnp_instance_id_from_sdl_path(device_path)?;

    let wide_id: Vec<u16> = instance_id.encode_utf16().chain(std::iter::once(0)).collect();
    let mut current_devinst: u32 = 0;
    let locate_result = unsafe {
        CM_Locate_DevNodeW(
            &mut current_devinst,
            wide_id.as_ptr(),
            CM_LOCATE_DEVNODE_NORMAL_FLAG,
        )
    };
    if locate_result != CM_CR_SUCCESS {
        debug!("CM_Locate_DevNodeW failed (0x{:x}) for {}", locate_result, instance_id);
        return None;
    }

    for _ in 0..16 {
        let device_id = read_devnode_device_id(current_devinst);
        let service = read_devnode_string_property(current_devinst, CM_DRP_SERVICE_PROPERTY);
        let manufacturer = read_devnode_string_property(current_devinst, CM_DRP_MFG_PROPERTY);
        let description =
            read_devnode_string_property(current_devinst, CM_DRP_DEVICEDESC_PROPERTY);

        if is_vigem_devnode_metadata(
            device_id.as_deref(),
            service.as_deref(),
            manufacturer.as_deref(),
            description.as_deref(),
        ) {
            return Some(true);
        }

        let mut parent_devinst: u32 = 0;
        let parent_result = unsafe { CM_Get_Parent(&mut parent_devinst, current_devinst, 0) };
        if parent_result != CM_CR_SUCCESS || parent_devinst == 0 || parent_devinst == current_devinst
        {
            break;
        }
        current_devinst = parent_devinst;
    }

    Some(false)
}

/// Stub PnP check on non-Windows platforms (no ViGEmBus there).
#[cfg(not(target_os = "windows"))]
fn is_vigem_pnp_path(_device_path: &str) -> Option<bool> {
    Some(false)
}

/// Configures SDL2 hints required for background polling and HIDAPI controller/sensor support.
fn configure_sdl_hints() {
    let hints = [
        ("SDL_JOYSTICK_ALLOW_BACKGROUND_EVENTS", "1"),
        // Off: Xbox-class pads are read through XInput. The raw-HID path reports all zeros for many wired pads
        // (third-party Xbox One pads: no button or stick ever arrives). Our virtual pads sit on XInput slots too;
        // they are skipped by slot number (see own_virtual_pad_reason) and one slot is kept free for a real pad.
        ("SDL_JOYSTICK_RAWINPUT", "0"),
        // (Only matters if RAWINPUT is turned back on.) RAWINPUT pairs each XInput-class pad with an XInput slot by
        // finding the one slot whose state matches. Our ViGEm pads mirror the physical pads, so a wired pad would be
        // paired with its own virtual pad: triggers read back what we wrote, Guide never registers.
        ("SDL_JOYSTICK_RAWINPUT_CORRELATE_XINPUT", "0"),
        ("SDL_JOYSTICK_HIDAPI_SWITCH", "1"),
        ("SDL_JOYSTICK_HIDAPI_JOY_CONS", "1"),
        ("SDL_JOYSTICK_HIDAPI_COMBINE_JOY_CONS", "0"),
        ("SDL_JOYSTICK_HIDAPI_VERTICAL_JOY_CONS", "1"),
        ("SDL_GAMECONTROLLER_USE_BUTTON_LABELS", "0"),
        ("SDL_JOYSTICK_HIDAPI_PS4_RUMBLE", "1"),
        ("SDL_JOYSTICK_HIDAPI_PS5_RUMBLE", "1"),
    ];

    for (hint_name, hint_value) in hints {
        if !sdl2::hint::set(hint_name, hint_value) {
            warn!("Failed to apply SDL2 hint {}={}", hint_name, hint_value);
        }
    }
}

/// Initializes logging with `env_logger`, defaulting to `info` when `RUST_LOG` is unset.
fn initialize_logging() {
    let environment = env_logger::Env::default().default_filter_or("info");
    env_logger::Builder::from_env(environment).init();
}

/// Builds the multi-threaded Tokio runtime used by the IPC, DSU, and signal tasks.
fn build_tokio_runtime() -> Result<Runtime, Box<dyn Error>> {
    let runtime = RuntimeBuilder::new_multi_thread()
        .thread_name("virtualpad-tokio")
        .enable_all()
        .build()?;
    Ok(runtime)
}

/// Spawns a Ctrl+C handler on the Tokio runtime to signal graceful loop termination.
fn spawn_shutdown_listener(runtime: &Runtime, shutdown_requested: Arc<AtomicBool>) {
    runtime.spawn(async move {
        match tokio::signal::ctrl_c().await {
            Ok(()) => {
                info!("Shutdown signal received; stopping virtualpad-daemon");
                shutdown_requested.store(true, Ordering::SeqCst);
            }
            Err(error_value) => {
                error!("Failed to listen for Ctrl+C shutdown signal: {}", error_value);
            }
        }
    });
}

/// Polls all pending SDL2 events for the current tick and routes them through `InputRouter`.
fn poll_sdl_events(
    sdl_host: &mut SdlControllerHost,
    input_router: &mut InputRouter,
    ws_server: &WsServer,
    dsu_state: &DsuState,
) -> bool {
    let pending_events: Vec<Event> = sdl_host.event_pump.poll_iter().collect();

    for event in pending_events {
        match event {
            Event::Quit { .. } => {
                info!("SDL2 quit event received");
                return true;
            }
            Event::ControllerDeviceAdded { which, .. } => {
                sdl_host.handle_device_added(which, input_router, ws_server, dsu_state);
            }
            Event::ControllerDeviceRemoved { which, .. } => {
                sdl_host.handle_device_removed(which, input_router, ws_server, dsu_state);
            }
            Event::ControllerButtonDown { which, button, .. } => {
                if let Some(stable_id) = sdl_host.instance_to_id.get(&which).cloned() {
                    input_router.handle_button(&stable_id, button, true);
                }
            }
            Event::ControllerButtonUp { which, button, .. } => {
                if let Some(stable_id) = sdl_host.instance_to_id.get(&which).cloned() {
                    input_router.handle_button(&stable_id, button, false);
                }
            }
            Event::ControllerAxisMotion {
                which,
                axis,
                value,
                ..
            } => {
                if let Some(stable_id) = sdl_host.instance_to_id.get(&which).cloned() {
                    input_router.handle_axis(&stable_id, axis, value);
                }
            }
            _ => {}
        }
    }

    false
}

/// Drains pending IPC commands without blocking the SDL2 loop and applies them.
fn process_ipc_commands(
    ws_server: &mut WsServer,
    input_router: &mut InputRouter,
    sdl_host: &mut SdlControllerHost,
    dsu_state: &DsuState,
    shutdown_requested: &Arc<AtomicBool>,
) {
    while let Some(command) = ws_server.try_recv_command() {
        if matches!(command, DaemonCommand::Shutdown) {
            info!("IPC Shutdown command received; stopping virtualpad-daemon");
            shutdown_requested.store(true, Ordering::SeqCst);
            break;
        }
        match input_router.handle_command(command) {
            Ok(events) => {
                SdlControllerHost::sync_player_indices(
                    input_router,
                    &sdl_host.id_to_instance,
                    &mut sdl_host.last_player_indices,
                );
                SdlControllerHost::broadcast_events(ws_server, events);
                SdlControllerHost::sync_dsu_slots(input_router, dsu_state);
            }
            Err(error_value) => {
                warn!("Rejected IPC command: {}", error_value);
            }
        }
    }
}

/// Runs the ~1ms SDL2 polling, input routing, IPC command, and state broadcast loop.
fn run_event_loop(
    sdl_host: &mut SdlControllerHost,
    input_router: &mut InputRouter,
    ws_server: &mut WsServer,
    dsu_state: &Arc<DsuState>,
    rumble_queue: &Arc<Mutex<Vec<PendingRumble>>>,
    shutdown_requested: &Arc<AtomicBool>,
    poll_interval: Duration,
) {
    #[cfg(target_os = "windows")]
    let _timer_guard = TimerResolutionGuard::acquire(1);

    info!(
        "Starting main event loop ({}ms SDL poll interval)",
        poll_interval.as_millis()
    );

    let mut last_battery_check = Instant::now();

    while !shutdown_requested.load(Ordering::SeqCst) {
        let tick_start = Instant::now();

        if poll_sdl_events(sdl_host, input_router, ws_server, dsu_state) {
            shutdown_requested.store(true, Ordering::SeqCst);
            break;
        }

        input_router.flush_virtual_devices();
        sdl_host.poll_sensors(input_router, dsu_state);
        process_ipc_commands(
            ws_server,
            input_router,
            sdl_host,
            dsu_state,
            shutdown_requested,
        );

        if let Ok(mut queue) = rumble_queue.lock() {
            if !queue.is_empty() {
                let drained: Vec<PendingRumble> = queue.drain(..).collect();
                drop(queue);
                sdl_host.flush_rumble(input_router, &drained);
            }
        }

        if last_battery_check.elapsed() >= Duration::from_secs(5) {
            sdl_host.poll_batteries(input_router, ws_server);
            last_battery_check = Instant::now();
        }

        if input_router.take_dirty_flag() {
            let snapshot = input_router.build_state_update();
            SdlControllerHost::broadcast_events(ws_server, vec![snapshot]);
        }

        let elapsed = tick_start.elapsed();
        if elapsed < poll_interval {
            std::thread::sleep(poll_interval - elapsed);
        }
    }
}

/// Starts `virtualpad-daemon`, initializes subsystems and servers, and runs until shutdown.
fn run() -> Result<(), Box<dyn Error>> {
    let daemon_config = DaemonConfig::parse();
    daemon_config.validate()?;

    let tokio_runtime = build_tokio_runtime()?;
    let shutdown_requested = Arc::new(AtomicBool::new(false));
    spawn_shutdown_listener(&tokio_runtime, Arc::clone(&shutdown_requested));

    let mut virtual_slots = virtual_device::create_virtual_slots()?;
    for (slot_index, slot) in virtual_slots.iter().enumerate() {
        info!("Virtual slot {} -> {}", slot_index + 1, slot.device_identifier());
    }
    info!("Created {} virtual gamepad slots", SLOT_COUNT);

    // The last slot is unplugged until a controller is assigned to it (router::LAZY_VIRTUAL_SLOT_INDEX): this leaves
    // one of Windows' 4 XInput slots free for a real Xbox-class pad.
    if let Some(mut lazy_device) = virtual_slots.pop() {
        let _ = lazy_device.destroy();
    }
    let virtual_slots: Vec<Option<Box<dyn virtual_device::VirtualGamepad>>> =
        virtual_slots.into_iter().map(Some).chain(std::iter::once(None)).collect();

    let mut input_router = InputRouter::new(virtual_slots);
    let mut sdl_host = SdlControllerHost::new()?;
    let mut ws_server = WsServer::new();
    let dsu_state = Arc::new(DsuState::new(SLOT_COUNT));

    // Forward intercepted Home/Guide presses to Node.js via IPC.
    let home_broadcaster = ws_server.event_broadcaster();
    input_router.on_home_button(move |controller_id, slot_index| {
        let event = DaemonEvent::HomeButtonPressed {
            controller_id,
            slot_index,
        };
        if let Ok(json) = serde_json::to_string(&event) {
            let _ = home_broadcaster.send(json);
        }
    });

    // Forward Back+Start (Minus+Plus) pause chord transitions to Node.js via IPC.
    let pause_broadcaster = ws_server.event_broadcaster();
    input_router.on_pause_combo(move |controller_id, slot_index, held| {
        let event = DaemonEvent::PauseComboChanged {
            controller_id,
            slot_index,
            held,
        };
        if let Ok(json) = serde_json::to_string(&event) {
            let _ = pause_broadcaster.send(json);
        }
    });

    // Forward held menu buttons to Node.js, which relays them to the pause menu window (the browser Gamepad API
    // does not reliably reach that window on Windows while a fullscreen game owns the foreground).
    let menu_broadcaster = ws_server.event_broadcaster();
    input_router.on_menu_input(move |controller_id, slot_index, buttons| {
        let event = DaemonEvent::MenuInput {
            controller_id,
            slot_index,
            buttons,
        };
        if let Ok(json) = serde_json::to_string(&event) {
            let _ = menu_broadcaster.send(json);
        }
    });

    // Forward virtual device force-feedback rumble back to assigned physical controllers.
    let rumble_queue: Arc<Mutex<Vec<PendingRumble>>> = Arc::new(Mutex::new(Vec::new()));
    for slot_index in 0..SLOT_COUNT {
        let queue_ref = Arc::clone(&rumble_queue);
        input_router.register_rumble_callback(slot_index, move |low_freq, high_freq, duration_ms| {
            if let Ok(mut queue) = queue_ref.lock() {
                queue.push(PendingRumble {
                    slot_index,
                    low_freq,
                    high_freq,
                    duration_ms,
                });
            }
        });
    }

    sdl_host.open_existing_controllers(&mut input_router, &ws_server, &dsu_state)?;
    let initial_state = input_router.build_state_update();
    ws_server.set_initial_state(&initial_state)?;

    let listen_addr = daemon_config.websocket_address();
    let bound_addr = tokio_runtime.block_on(ws_server.listen(&listen_addr))?;
    info!("WebSocket server listening on {}", bound_addr);

    let dsu_address = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), daemon_config.dsu_port);
    let dsu_state_for_server = Arc::clone(&dsu_state);
    let dsu_shutdown = Arc::clone(&shutdown_requested);
    tokio_runtime.spawn(async move {
        if let Err(error_value) =
            dsu::run_server(dsu_address, dsu_state_for_server, dsu_shutdown).await
        {
            error!("DSU UDP server exited with error: {}", error_value);
        }
    });
    info!("DSU/Cemuhook UDP server listening on {}", dsu_address);

    run_event_loop(
        &mut sdl_host,
        &mut input_router,
        &mut ws_server,
        &dsu_state,
        &rumble_queue,
        &shutdown_requested,
        daemon_config.poll_interval(),
    );

    info!("virtualpad-daemon shut down cleanly");
    Ok(())
}

/// Program entry point; initializes logging and exits with a non-zero status on fatal error.
fn main() {
    initialize_logging();

    if let Err(error_value) = run() {
        error!("Fatal virtualpad-daemon error: {}", error_value);
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use super::{
        compose_stable_id, extract_pnp_instance_id_from_sdl_path, is_vigem_devnode_metadata,
        own_virtual_pad_reason, parse_xinput_driver_path,
    };

    const RAW_X360_PATH: &str =
        "\\\\?\\HID#VID_045E&PID_028E&IG_00#3&1fe012d6&0&0000#{4d1e55b2-f16f-11cf-88cb-001111000030}";

    fn set<T: std::hash::Hash + Eq + Clone>(items: &[T]) -> HashSet<T> {
        items.iter().cloned().collect()
    }

    #[test]
    fn real_wired_x360_pad_is_never_dropped_for_sharing_our_ids() {
        // Four ViGEm pads own XInput slots 0-3; a real 045e:028e pad served by RAWINPUT whose PnP parents are
        // a USB hub (not ViGEmBus) must be opened, whatever SDL player index it was given.
        let owned = set(&[0u32, 1, 2, 3]);
        let own_paths = set(&[
            "vigem://x360/slot-1/xinput-0".to_string(),
            "vigem://x360/slot-2/xinput-1".to_string(),
        ]);
        assert_eq!(
            own_virtual_pad_reason(0x045E, 0x028E, "Xbox 360 Controller", Some(RAW_X360_PATH), &own_paths, &owned, Some(false)),
            None
        );
        // Unknown ancestry is not evidence either
        assert_eq!(
            own_virtual_pad_reason(0x045E, 0x028E, "Controller (XBOX 360 For Windows)", Some(RAW_X360_PATH), &own_paths, &owned, None),
            None
        );
        // Nor is a missing path
        assert_eq!(
            own_virtual_pad_reason(0x045E, 0x028E, "Xbox 360 Controller", None, &own_paths, &owned, None),
            None
        );
    }

    #[test]
    fn own_virtual_pads_are_recognised_by_positive_evidence() {
        let none_owned: HashSet<u32> = HashSet::new();
        let linux_paths = set(&["/dev/input/event21".to_string()]);
        assert!(own_virtual_pad_reason(0x045E, 0x028E, "Xbox 360 Controller", Some("/dev/input/event21"), &linux_paths, &none_owned, Some(false)).is_some());
        assert!(own_virtual_pad_reason(0x045E, 0x028E, "Virtual Pad 2", Some("/dev/input/event30"), &linux_paths, &none_owned, Some(false)).is_some());
        assert!(own_virtual_pad_reason(0x045E, 0x028E, "Xbox 360 Controller", Some(RAW_X360_PATH), &HashSet::new(), &none_owned, Some(true)).is_some());
        // SDL's XInput driver (RAWINPUT unavailable): its path names the XInput slot, which is real evidence
        let owned = set(&[1u32, 2]);
        assert!(own_virtual_pad_reason(0x045E, 0x028E, "XInput Controller", Some("XInput#2"), &HashSet::new(), &owned, None).is_some());
        assert_eq!(own_virtual_pad_reason(0x045E, 0x028E, "XInput Controller", Some("XInput#0"), &HashSet::new(), &owned, None), None);
    }

    #[test]
    fn other_ids_are_physical_unless_the_path_is_ours() {
        let owned = set(&[0u32, 1, 2, 3]);
        assert_eq!(own_virtual_pad_reason(0x045E, 0x0B12, "Virtual Pad 1", Some("x"), &HashSet::new(), &owned, Some(true)), None);
        assert_eq!(own_virtual_pad_reason(0x054C, 0x09CC, "Wireless Controller", Some("XInput#0"), &HashSet::new(), &owned, None), None);
        assert!(own_virtual_pad_reason(0x054C, 0x09CC, "x", Some("/dev/input/event5"), &set(&["/dev/input/event5".to_string()]), &owned, None).is_some());
    }

    #[test]
    fn parses_sdl_xinput_driver_paths_only() {
        assert_eq!(parse_xinput_driver_path("XInput#0"), Some(0));
        assert_eq!(parse_xinput_driver_path("XInput#3"), Some(3));
        assert_eq!(parse_xinput_driver_path("XInput#4"), None);
        assert_eq!(parse_xinput_driver_path(RAW_X360_PATH), None);
        assert_eq!(extract_pnp_instance_id_from_sdl_path("XInput#1"), None);
    }

    #[test]
    fn stable_ids_survive_reconnects_without_a_serial() {
        let first = compose_stable_id(0x045E, 0x028E, None, Some(RAW_X360_PATH), "Xbox 360 Controller", 7);
        let again = compose_stable_id(0x045E, 0x028E, Some("  "), Some(RAW_X360_PATH), "Xbox 360 Controller", 12);
        assert_eq!(first, again);
        assert!(first.starts_with("path:045e:028e:"));
        let other_port = compose_stable_id(0x045E, 0x028E, None, Some("\\\\?\\HID#VID_045E&PID_028E&IG_00#3&aaaa&0&0000#{x}"), "Xbox 360 Controller", 7);
        assert_ne!(first, other_port);
        assert_eq!(compose_stable_id(0x057E, 0x2009, Some("98:B6:E9:00:11:22"), Some("p"), "Pro", 1), "057e:2009:98:B6:E9:00:11:22");
        assert_eq!(compose_stable_id(0x1234, 0x5678, None, None, "Pad", 3), "sdl:1234:5678:Pad:3");
    }

    #[test]
    fn extracts_pnp_instance_id_from_windows_hid_path() {
        let sdl_path = "\\\\?\\HID#VID_045E&PID_028E&IG_09#3&1fe012d6&0&0000#{4d1e55b2-f16f-11cf-88cb-001111000030}";
        assert_eq!(
            extract_pnp_instance_id_from_sdl_path(sdl_path).as_deref(),
            Some("HID\\VID_045E&PID_028E&IG_09\\3&1fe012d6&0&0000")
        );
    }

    #[test]
    fn returns_none_for_invalid_sdl_paths() {
        assert_eq!(extract_pnp_instance_id_from_sdl_path(""), None);
        assert_eq!(extract_pnp_instance_id_from_sdl_path("   "), None);
        assert_eq!(extract_pnp_instance_id_from_sdl_path("not_a_device_path"), None);
    }

    #[test]
    fn matches_vigem_metadata_variants_without_false_positives() {
        assert!(is_vigem_devnode_metadata(
            Some("ROOT\\VIGEMBUS\\0000"),
            None,
            None,
            None
        ));
        assert!(is_vigem_devnode_metadata(
            Some("USB\\VID_045E&PID_028E\\1234"),
            Some("ViGEmBus"),
            None,
            None
        ));
        assert!(is_vigem_devnode_metadata(
            None,
            None,
            Some("Nefarius Software Solutions e.U."),
            None
        ));
        assert!(is_vigem_devnode_metadata(
            None,
            None,
            None,
            Some("Nefarius Virtual Gamepad Emulation Bus")
        ));
        // Hubs and host controllers above a real USB pad, and other "virtual gamepad" drivers, do not match
        assert!(!is_vigem_devnode_metadata(
            Some("USB\\ROOT_HUB30\\4&2d2b2b7b&0&0"),
            Some("USBHUB3"),
            Some("(Standard USB HUBs)"),
            Some("USB Root Hub (USB 3.0)")
        ));
        assert!(!is_vigem_devnode_metadata(None, None, Some("Valve"), Some("Steam Virtual Gamepad")));
        assert!(!is_vigem_devnode_metadata(
            Some("USB\\VID_045E&PID_028E\\08FEC0A1"),
            Some("xusb22"),
            Some("Microsoft"),
            Some("Xbox 360 Controller for Windows")
        ));
    }
}
