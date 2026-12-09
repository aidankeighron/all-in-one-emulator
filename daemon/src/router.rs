//! Core input routing module for `virtualpad-daemon`.
//!
//! Maps physical controllers (identified by persistent IDs) to the 4 persistent
//! virtual controller slots (`0..SLOT_COUNT`), handles disconnect/reconnect resilience,
//! Joy-Con split/combine pairing, Home/Guide button interception, player LED updates,
//! and slot management commands.

use std::collections::{HashMap, HashSet};
use std::fmt;

use sdl2::controller::{Axis, Button};

/// Sensor channels read from physical controllers for DSU streaming.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SensorType {
    /// 3-axis accelerometer (`m/s^2`).
    Accelerometer,
    /// 3-axis gyroscope (`rad/s`).
    Gyroscope,
}

use crate::config::{
    BatteryLevel, ConnectionType, ControllerKind, JoyConMode, PhysicalController, VirtualSlot,
    SLOT_COUNT,
};
use crate::dsu::{
    MotionData, SlotInfo, BATTERY_DYING, BATTERY_FULL, BATTERY_HIGH, BATTERY_LOW, BATTERY_MEDIUM,
    BATTERY_NONE, CONNECTION_TYPE_BLUETOOTH, CONNECTION_TYPE_NONE, CONNECTION_TYPE_USB,
    DEVICE_MODEL_FULL_GYRO, DEVICE_MODEL_NONE, SLOT_STATE_CONNECTED, fake_mac_for_slot,
};
use crate::protocol::{DaemonCommand, DaemonEvent};
use crate::virtual_device::{VirtualAxis, VirtualButton, VirtualDeviceError, VirtualGamepad};

/// Nintendo USB vendor ID used for Joy-Con, Switch Pro, and Wii Remote detection.
const NINTENDO_VENDOR_ID: u16 = 0x057E;
/// Nintendo Switch Left Joy-Con USB/Bluetooth product ID.
const JOYCON_LEFT_PRODUCT_ID: u16 = 0x2006;
/// Nintendo Switch Right Joy-Con USB/Bluetooth product ID.
const JOYCON_RIGHT_PRODUCT_ID: u16 = 0x2007;
/// Nintendo Switch Pro Controller USB/Bluetooth product ID.
const SWITCH_PRO_PRODUCT_ID: u16 = 0x2009;
/// Nintendo Wii Remote product ID (`RVL-CNT-01`).
const WIIMOTE_PRODUCT_ID: u16 = 0x0306;
/// Nintendo Wii Remote Plus product ID (`RVL-CNT-01-TR`).
const WIIMOTE_PLUS_PRODUCT_ID: u16 = 0x0330;
/// Nintendo GameCube adapter USB product ID.
const GAMECUBE_ADAPTER_PRODUCT_ID: u16 = 0x0337;
/// Sony USB vendor ID.
const SONY_VENDOR_ID: u16 = 0x054C;
/// Microsoft Xbox USB vendor ID.
const MICROSOFT_VENDOR_ID: u16 = 0x045E;

/// The last virtual slot is plugged in lazily: only while a controller is actually connected to it. Windows has
/// only 4 XInput user slots; with all 4 always held by our virtual pads, a real Xbox-class pad has no XInput
/// slot left, so SDL can read nothing from it (the raw HID path reports zeros for many wired pads). Keeping one
/// slot unplugged until it is needed leaves a real XInput slot free whenever fewer than 4 controllers are in use.
const LAZY_VIRTUAL_SLOT_INDEX: usize = SLOT_COUNT - 1;

/// Conversion factor from SDL2 radians/sec to DSU degrees/sec.
const RAD_TO_DEG: f32 = 180.0 / std::f32::consts::PI;

/// Conversion factor from SDL2 m/s^2 to DSU gravitational units (`g`).
const METERS_PER_SEC2_TO_G: f32 = 1.0 / 9.80665;

/// Callback invoked when the Home/Guide/PS button is pressed on a controller.
pub type HomeButtonCallback = Box<dyn Fn(String, Option<usize>) + Send>;

/// Callback invoked when the Back+Start (Minus+Plus) pause chord state changes.
pub type PauseComboCallback = Box<dyn Fn(String, Option<usize>, bool) + Send>;

/// Callback invoked when the set of held "menu" buttons of a controller (or Joy-Con pair) changes.
/// Arguments: controller id (left half's id for a combined pair), assigned slot, held button names.
pub type MenuInputCallback = Box<dyn Fn(String, Option<usize>, Vec<String>) + Send>;

/// Menu button names reported by [`MenuInputCallback`], in bit order. They follow the virtual pad's
/// (Xbox, positional) layout, i.e. exactly what the pad would report through the virtual slot.
pub const MENU_BUTTON_NAMES: [&str; 14] = [
    "a", "b", "x", "y", "back", "start", "lb", "rb", "up", "down", "left", "right", "ls", "rs",
];

/// Stick deflection that counts as a menu direction, and the lower value it must fall back under
/// before the direction is released again (hysteresis, so a stick resting near the edge does not chatter).
const MENU_STICK_ENGAGE: i32 = 16_384;
const MENU_STICK_RELEASE: i32 = 12_000;

/// Mapped sensor payload forwarded to a DSU slot.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SensorData {
    /// SDL2 sensor type (accelerometer or gyroscope).
    pub sensor_type: SensorType,
    /// Three-axis sensor sample values (m/s^2 for accel, rad/s for gyro).
    pub values: [f32; 3],
}

/// Metadata supplied when a physical SDL controller is opened.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ControllerDescriptor {
    /// Unique controller identifier (persistent ID or SDL instance ID string).
    pub id: String,
    /// Human-readable controller name.
    pub name: String,
    /// USB/Bluetooth vendor ID.
    pub vendor_id: u16,
    /// USB/Bluetooth product ID.
    pub product_id: u16,
    /// Optional explicit controller kind override.
    pub kind: Option<ControllerKind>,
    /// Whether the controller exposes a gyroscope sensor.
    pub has_gyro: bool,
    /// Whether the controller exposes an accelerometer sensor.
    pub has_accelerometer: bool,
    /// Initial battery level if known.
    pub battery_level: Option<BatteryLevel>,
    /// Physical transport connection type.
    pub connection_type: ConnectionType,
}

impl ControllerDescriptor {
    /// Creates a minimal descriptor for testing or manual controller registration.
    pub fn basic(id: impl Into<String>, name: impl Into<String>, vendor_id: u16, product_id: u16) -> Self {
        Self {
            id: id.into(),
            name: name.into(),
            vendor_id,
            product_id,
            kind: None,
            has_gyro: false,
            has_accelerometer: false,
            battery_level: None,
            connection_type: ConnectionType::Unknown,
        }
    }
}

/// Errors returned by [`InputRouter`] slot and Joy-Con management operations.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RouterError {
    /// Target slot index is outside `0..SLOT_COUNT`.
    InvalidSlot {
        /// Out-of-bounds slot index.
        slot_index: usize,
    },
    /// Referenced physical controller ID is not known to the router.
    ControllerNotFound {
        /// Controller ID that could not be located.
        controller_id: String,
    },
    /// Physical controller has no currently assigned virtual slot.
    ControllerNotAssigned {
        /// Controller ID that is currently unassigned.
        controller_id: String,
    },
    /// Operation requires a Joy-Con controller, but another kind was supplied.
    NotAJoyCon {
        /// Controller ID that is not a Joy-Con.
        controller_id: String,
    },
    /// Combined mode was requested without a free, connected opposite-side Joy-Con.
    NoPartnerJoyCon {
        /// Controller ID missing a partner Joy-Con.
        controller_id: String,
    },
    /// All virtual slots are currently occupied or reserved.
    NoFreeSlot,
    /// Joy-Con is already in the requested mode.
    AlreadyInMode {
        /// Joy-Con controller ID.
        controller_id: String,
        /// Mode the Joy-Con is already using.
        mode: JoyConMode,
    },
}

impl fmt::Display for RouterError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            RouterError::InvalidSlot { slot_index } => {
                write!(
                    formatter,
                    "invalid virtual slot index {slot_index}; expected 0..{SLOT_COUNT}"
                )
            }
            RouterError::ControllerNotFound { controller_id } => {
                write!(formatter, "physical controller '{controller_id}' not found")
            }
            RouterError::ControllerNotAssigned { controller_id } => {
                write!(
                    formatter,
                    "physical controller '{controller_id}' is not assigned to any slot"
                )
            }
            RouterError::NotAJoyCon { controller_id } => {
                write!(
                    formatter,
                    "physical controller '{controller_id}' is not a Joy-Con"
                )
            }
            RouterError::NoPartnerJoyCon { controller_id } => {
                write!(
                    formatter,
                    "no available opposite-side Joy-Con to combine with '{controller_id}'"
                )
            }
            RouterError::NoFreeSlot => {
                write!(formatter, "no free virtual slot available")
            }
            RouterError::AlreadyInMode {
                controller_id,
                mode,
            } => {
                write!(
                    formatter,
                    "Joy-Con '{controller_id}' is already in {mode:?} mode"
                )
            }
        }
    }
}

impl std::error::Error for RouterError {}

/// Represents a pair of Left and Right Joy-Cons merged onto one virtual slot.
#[derive(Debug, Clone, PartialEq, Eq)]
struct JoyConPair {
    left_id: String,
    right_id: String,
    slot_index: usize,
}

impl JoyConPair {
    /// Returns `true` if `controller_id` is either half of this pair.
    fn contains(&self, controller_id: &str) -> bool {
        self.left_id == controller_id || self.right_id == controller_id
    }
}

/// No-op virtual gamepad used in unit tests when OS virtual devices are unavailable.
struct NullVirtualGamepad {
    identifier: String,
}

impl NullVirtualGamepad {
    fn new(slot_index: usize) -> Self {
        Self {
            identifier: format!("null://slot-{}", slot_index + 1),
        }
    }
}

impl VirtualGamepad for NullVirtualGamepad {
    fn create(slot_index: usize) -> Result<Self, VirtualDeviceError> {
        Ok(Self::new(slot_index))
    }

    fn set_button(&mut self, _button: VirtualButton, _pressed: bool) -> Result<(), VirtualDeviceError> {
        Ok(())
    }

    fn set_axis(&mut self, _axis: VirtualAxis, _value: i32) -> Result<(), VirtualDeviceError> {
        Ok(())
    }

    fn reset(&mut self) -> Result<(), VirtualDeviceError> {
        Ok(())
    }

    fn set_player_led(&mut self, _player: u8) -> Result<(), VirtualDeviceError> {
        Ok(())
    }

    fn set_rumble_callback(&mut self, _callback: Box<dyn Fn(u16, u16, u32) + Send>) {}

    fn device_identifier(&self) -> &str {
        &self.identifier
    }

    fn destroy(&mut self) -> Result<(), VirtualDeviceError> {
        Ok(())
    }
}

/// Per-slot motion accumulator combining recent accelerometer and gyroscope samples.
#[derive(Debug, Clone, Copy, Default)]
struct SlotMotionAccumulator {
    accel: [f32; 3],
    gyro: [f32; 3],
}

/// Routes physical controller input and connection lifecycle events to the 4 virtual slots.
pub struct InputRouter {
    slots: [VirtualSlot; SLOT_COUNT],
    /// `None` for the lazy slot (see [`LAZY_VIRTUAL_SLOT_INDEX`]) while nothing is assigned to it.
    virtual_devices: Vec<Option<Box<dyn VirtualGamepad>>>,
    physical_controllers: HashMap<String, PhysicalController>,
    assignments: HashMap<String, usize>,
    joycon_pairs: Vec<JoyConPair>,
    manually_split_joycons: HashSet<String>,
    held_back_start: HashMap<String, (bool, bool)>,
    pause_combo_active: bool,
    home_button_callbacks: Vec<HomeButtonCallback>,
    pause_combo_callbacks: Vec<PauseComboCallback>,
    menu_input_callbacks: Vec<MenuInputCallback>,
    /// Held menu buttons per physical controller id (bitmask over [`MENU_BUTTON_NAMES`]).
    menu_buttons: HashMap<String, u32>,
    /// Left-stick menu directions per physical controller id (bitmask over [`MENU_BUTTON_NAMES`]).
    menu_sticks: HashMap<String, u32>,
    /// Last reported menu mask per menu key (controller id, or a combined pair's left id).
    menu_reported: HashMap<String, u32>,
    motion_buffers: [SlotMotionAccumulator; SLOT_COUNT],
    dirty: bool,
}

impl Default for InputRouter {
    fn default() -> Self {
        Self::new_headless()
    }
}

impl InputRouter {
    /// Creates a new [`InputRouter`] backed by the provided [`VirtualGamepad`] slots.
    pub fn new(virtual_devices: Vec<Option<Box<dyn VirtualGamepad>>>) -> Self {
        Self {
            slots: std::array::from_fn(VirtualSlot::new),
            virtual_devices,
            physical_controllers: HashMap::new(),
            assignments: HashMap::new(),
            joycon_pairs: Vec::new(),
            manually_split_joycons: HashSet::new(),
            held_back_start: HashMap::new(),
            pause_combo_active: false,
            home_button_callbacks: Vec::new(),
            pause_combo_callbacks: Vec::new(),
            menu_input_callbacks: Vec::new(),
            menu_buttons: HashMap::new(),
            menu_sticks: HashMap::new(),
            menu_reported: HashMap::new(),
            motion_buffers: [SlotMotionAccumulator::default(); SLOT_COUNT],
            dirty: false,
        }
    }

    /// Creates a headless [`InputRouter`] backed by no-op virtual gamepads for testing.
    pub fn new_headless() -> Self {
        let virtual_devices: Vec<Option<Box<dyn VirtualGamepad>>> = (0..SLOT_COUNT)
            .map(|slot_index| Some(Box::new(NullVirtualGamepad::new(slot_index)) as Box<dyn VirtualGamepad>))
            .collect();
        Self::new(virtual_devices)
    }

    /// Registers a callback invoked when a Home/Guide/PS button press is intercepted.
    pub fn on_home_button<F>(&mut self, callback: F)
    where
        F: Fn(String, Option<usize>) + Send + 'static,
    {
        self.home_button_callbacks.push(Box::new(callback));
    }

    /// Registers a callback invoked when the Back+Start (Minus+Plus) pause chord transitions.
    pub fn on_pause_combo<F>(&mut self, callback: F)
    where
        F: Fn(String, Option<usize>, bool) + Send + 'static,
    {
        self.pause_combo_callbacks.push(Box::new(callback));
    }

    /// Registers a callback invoked whenever the held menu buttons of a controller change
    /// (used to drive the pause menu without relying on the browser Gamepad API).
    pub fn on_menu_input<F>(&mut self, callback: F)
    where
        F: Fn(String, Option<usize>, Vec<String>) + Send + 'static,
    {
        self.menu_input_callbacks.push(Box::new(callback));
    }

    /// Returns the OS device identifiers of this daemon's own virtual slots
    /// (`/dev/input/eventN` on Linux, `vigem://...` on Windows).
    pub fn own_device_identifiers(&self) -> HashSet<String> {
        self.virtual_devices
            .iter()
            .flatten()
            .map(|device| device.device_identifier().to_string())
            .collect()
    }

    /// Returns the XInput user indices (`0..=3`) owned by Windows ViGEm virtual slots.
    pub fn owned_xinput_indices(&self) -> HashSet<u32> {
        self.virtual_devices
            .iter()
            .flatten()
            .filter_map(|device| device.owned_xinput_user_index())
            .collect()
    }

    /// Flushes any staged virtual gamepad changes once at the end of a polling tick.
    pub fn flush_virtual_devices(&mut self) {
        for device in self.virtual_devices.iter_mut().flatten() {
            let _ = device.flush();
        }
    }

    /// Returns `true` if `button` corresponds to the Home / Guide / PS button.
    pub fn is_home_button(button: Button) -> bool {
        matches!(button, Button::Guide)
    }

    /// Returns `true` if a controller is a real Wii Remote that must stay excluded
    /// so Dolphin passthrough continues working untouched.
    pub fn is_excluded_wiimote(vendor_id: u16, product_id: u16, name: &str) -> bool {
        if vendor_id == NINTENDO_VENDOR_ID
            && (product_id == WIIMOTE_PRODUCT_ID || product_id == WIIMOTE_PLUS_PRODUCT_ID)
        {
            return true;
        }
        let lower = name.to_ascii_lowercase();
        lower.contains("wii remote") || lower.contains("rvl-cnt")
    }

    /// Infers the [`ControllerKind`] from USB/Bluetooth vendor ID, product ID, and name.
    pub fn detect_controller_kind(vendor: u16, product: u16, name: &str) -> ControllerKind {
        if vendor == NINTENDO_VENDOR_ID {
            match product {
                JOYCON_LEFT_PRODUCT_ID => return ControllerKind::SwitchJoyConLeft,
                JOYCON_RIGHT_PRODUCT_ID => return ControllerKind::SwitchJoyConRight,
                SWITCH_PRO_PRODUCT_ID => return ControllerKind::Switch,
                GAMECUBE_ADAPTER_PRODUCT_ID => return ControllerKind::GameCube,
                _ => {}
            }
        }

        let lower = name.to_ascii_lowercase();
        if lower.contains("joy-con (l)") || lower.contains("joycon (l)") || lower.contains("joy-con left") {
            return ControllerKind::SwitchJoyConLeft;
        }
        if lower.contains("joy-con (r)") || lower.contains("joycon (r)") || lower.contains("joy-con right") {
            return ControllerKind::SwitchJoyConRight;
        }
        if lower.contains("gamecube") {
            return ControllerKind::GameCube;
        }
        if lower.contains("switch") || lower.contains("nintendo") || vendor == NINTENDO_VENDOR_ID {
            return ControllerKind::Switch;
        }
        if vendor == SONY_VENDOR_ID
            || lower.contains("playstation")
            || lower.contains("dualshock")
            || lower.contains("dualsense")
            || lower.contains("ps4")
            || lower.contains("ps5")
            || lower.contains("ps3")
        {
            return ControllerKind::PlayStation;
        }
        if vendor == MICROSOFT_VENDOR_ID || lower.contains("xbox") || lower.contains("xinput") {
            return ControllerKind::Xbox;
        }

        ControllerKind::Generic
    }

    /// Handles a physical controller connection event.
    ///
    /// If the controller ID was previously assigned to a slot, routing resumes
    /// to that slot. Otherwise, the controller is automatically assigned to the
    /// first free virtual slot if one is available.
    pub fn handle_controller_added(&mut self, descriptor: ControllerDescriptor) -> Vec<DaemonEvent> {
        let mut events = Vec::new();
        let resolved_kind = descriptor.kind.unwrap_or_else(|| {
            Self::detect_controller_kind(
                descriptor.vendor_id,
                descriptor.product_id,
                &descriptor.name,
            )
        });
        let existing_slot = self.assignments.get(&descriptor.id).copied();

        let joycon_mode = match resolved_kind {
            ControllerKind::SwitchJoyConLeft => {
                if self.find_pair_for(&descriptor.id).is_some() {
                    Some(JoyConMode::Combined)
                }
                else {
                    Some(JoyConMode::SplitLeft)
                }
            }
            ControllerKind::SwitchJoyConRight => {
                if self.find_pair_for(&descriptor.id).is_some() {
                    Some(JoyConMode::Combined)
                }
                else {
                    Some(JoyConMode::SplitRight)
                }
            }
            _ => None,
        };

        let pair_partner_id = self
            .find_pair_for(&descriptor.id)
            .map(|pair| {
                if pair.left_id == descriptor.id {
                    pair.right_id.clone()
                }
                else {
                    pair.left_id.clone()
                }
            });

        let controller = PhysicalController {
            id: descriptor.id.clone(),
            name: descriptor.name,
            kind: resolved_kind,
            vendor_id: descriptor.vendor_id,
            product_id: descriptor.product_id,
            has_gyro: descriptor.has_gyro,
            has_accelerometer: descriptor.has_accelerometer,
            battery_level: descriptor.battery_level,
            connection_type: descriptor.connection_type,
            assigned_slot: existing_slot,
            joycon_mode,
            pair_partner_id,
            connected: true,
        };

        let controller_name = controller.name.clone();
        self.physical_controllers
            .insert(descriptor.id.clone(), controller.clone());
        events.push(DaemonEvent::ControllerConnected { controller });

        if let Some(slot_index) = existing_slot {
            self.slots[slot_index].assigned_physical = Some(descriptor.id.clone());
            self.slots[slot_index].active = true;
            self.sync_lazy_virtual_pad();
            let _ = self.set_slot_led(slot_index);
            self.dirty = true;
            events.push(self.build_state_update());
            return events;
        }

        // A free slot first. When every slot is only *reserved* by controllers that are gone (each reconnect of a pad
        // without a serial number used to get a new id, so a wired pad unplugged a few times filled all four slots and
        // the next one got none, i.e. did nothing), a controller that is actually here takes over such a slot.
        let target_slot = self.first_free_slot().or_else(|| {
            self.reclaimable_slot(descriptor.vendor_id, descriptor.product_id, &controller_name)
        });
        if let Some(free_slot) = target_slot {
            if self.is_slot_occupied(free_slot) {
                self.release_stale_slot(free_slot);
            }
            if let Ok(mut assign_events) = self.assign(&descriptor.id, free_slot) {
                events.append(&mut assign_events);
            }
        }
        else {
            log::info!(
                "Controller '{}' ({}) connected but all {} virtual slots are held by connected controllers; leaving it unassigned",
                controller_name, descriptor.id, SLOT_COUNT
            );
            self.dirty = true;
            events.push(self.build_state_update());
        }

        events
    }

    /// Picks a slot whose occupants are all disconnected, preferring one held by the same kind of controller
    /// (same vendor, product and name: most likely this very pad, reconnected under a new id).
    fn reclaimable_slot(&self, vendor_id: u16, product_id: u16, name: &str) -> Option<usize> {
        let stale: Vec<usize> = (0..SLOT_COUNT)
            .filter(|&slot_index| {
                let ids = self.ids_in_slot(slot_index);
                !ids.is_empty() && ids.iter().all(|id| !self.is_connected(id))
            })
            .collect();
        let same_kind = stale.iter().copied().find(|&slot_index| {
            self.ids_in_slot(slot_index).iter().any(|id| {
                self.physical_controllers.get(id).is_some_and(|controller| {
                    controller.vendor_id == vendor_id
                        && controller.product_id == product_id
                        && controller.name == name
                })
            })
        });
        same_kind.or_else(|| stale.first().copied())
    }

    /// Frees a slot held only by disconnected controllers. Controllers whose id can never come back
    /// (instance-based `sdl:` ids) are forgotten; others keep their record, just without a slot.
    fn release_stale_slot(&mut self, slot_index: usize) {
        let occupants = self.ids_in_slot(slot_index);
        self.vacate_slot(slot_index);
        for id in occupants {
            log::info!("Virtual slot {} was reserved for disconnected controller {}; reusing it", slot_index + 1, id);
            if id.starts_with("sdl:") && !self.is_connected(&id) {
                self.physical_controllers.remove(&id);
                self.manually_split_joycons.remove(&id);
            }
        }
        self.dirty = true;
    }

    /// Handles a physical controller disconnection event.
    ///
    /// Keeps the assigned virtual slot alive and retains the controller-to-slot
    /// mapping for reconnection while resetting the virtual device to neutral.
    pub fn handle_controller_removed(&mut self, id: &str) -> Vec<DaemonEvent> {
        let mut events = Vec::new();

        if let Some(controller) = self.physical_controllers.get_mut(id) {
            controller.connected = false;
        }
        else {
            return events;
        }

        self.held_back_start.remove(id);
        self.manually_split_joycons.remove(id);
        self.menu_buttons.remove(id);
        self.menu_sticks.remove(id);
        self.emit_menu_input(id);

        let slot_index = self.assignments.get(id).copied();
        self.update_pause_combo_state(id, slot_index);

        events.push(DaemonEvent::ControllerDisconnected {
            controller_id: id.to_string(),
        });

        if let Some(slot_idx) = slot_index {
            self.neutralize_virtual_device(slot_idx);
            let any_connected = if let Some(pair) = self.find_pair_for(id) {
                self.is_connected(&pair.left_id) || self.is_connected(&pair.right_id)
            }
            else {
                false
            };
            self.slots[slot_idx].active = any_connected;
        }
        self.sync_lazy_virtual_pad();

        self.dirty = true;
        events.push(self.build_state_update());
        events
    }

    /// Updates a physical controller's battery level and emits a [`DaemonEvent::BatteryUpdate`]
    /// if the level changed.
    pub fn update_battery(&mut self, id: &str, level: BatteryLevel) -> Option<DaemonEvent> {
        let controller = self.physical_controllers.get_mut(id)?;
        if controller.battery_level == Some(level) {
            return None;
        }
        controller.battery_level = Some(level);
        self.dirty = true;
        Some(DaemonEvent::BatteryUpdate {
            controller_id: id.to_string(),
            level,
        })
    }

    /// Routes a button input from a physical controller to its assigned virtual slot.
    ///
    /// Returns `None` if the button is the Home/Guide/PS button (emitting a
    /// [`DaemonEvent::HomeButtonPressed`] event via callbacks instead), if the controller
    /// is unknown/disconnected/unassigned, or if filtered out in Combined Joy-Con mode.
    pub fn handle_button(
        &mut self,
        id: &str,
        button: Button,
        pressed: bool,
    ) -> Option<(usize, Button, bool)> {
        let (connected, joycon_mode) = {
            let controller = self.physical_controllers.get(id)?;
            (controller.connected, controller.joycon_mode)
        };
        if !connected {
            return None;
        }

        let slot_index = self.assignments.get(id).copied();

        if matches!(button, Button::Back | Button::Start) {
            let entry = self
                .held_back_start
                .entry(id.to_string())
                .or_insert((false, false));
            if button == Button::Back {
                entry.0 = pressed;
            }
            else {
                entry.1 = pressed;
            }
            self.update_pause_combo_state(id, slot_index);
        }

        if Self::is_home_button(button) {
            if pressed {
                for callback in &self.home_button_callbacks {
                    callback(id.to_string(), slot_index);
                }
            }
            return None;
        }

        // The button as the virtual pad would see it (Joy-Con halves merged or rotated). Computed before the slot
        // check so the menu input also works for a controller that has no slot.
        let (pair_slot, mapped_button) = if let Some(pair) = self.find_pair_for(id) {
            (Some(pair.slot_index), Self::map_combined_joycon_button(pair, id, button))
        }
        else if let Some(mode) = joycon_mode {
            (None, Some(Self::map_split_joycon_button(mode, button)))
        }
        else {
            (None, Some(button))
        };
        let mapped_button = mapped_button?;
        self.update_menu_button(id, mapped_button, pressed);

        let slot = slot_index?;
        let target_slot = pair_slot.unwrap_or(slot);

        if let Some(virtual_button) = sdl_button_to_virtual(mapped_button) {
            if let Some(device) = self.virtual_devices.get_mut(target_slot).and_then(|slot| slot.as_mut()) {
                let _ = device.stage_button(virtual_button, pressed);
            }
        }

        Some((target_slot, mapped_button, pressed))
    }

    /// Routes an axis input from a physical controller to its assigned virtual slot.
    pub fn handle_axis(&mut self, id: &str, axis: Axis, value: i16) -> Option<(usize, Axis, i16)> {
        let (connected, joycon_mode) = {
            let controller = self.physical_controllers.get(id)?;
            (controller.connected, controller.joycon_mode)
        };
        if !connected {
            return None;
        }

        // Mapped as the virtual pad sees it, before the slot check (menu input works without a slot too)
        let (pair_slot, mapped) = if let Some(pair) = self.find_pair_for(id) {
            (
                Some(pair.slot_index),
                Self::map_combined_joycon_axis(pair, id, axis).map(|mapped_axis| (mapped_axis, value)),
            )
        }
        else if let Some(mode) = joycon_mode {
            (None, Some(Self::map_split_joycon_axis(mode, axis, value)))
        }
        else {
            (None, Some((axis, value)))
        };
        let (mapped_axis, mapped_value) = mapped?;
        self.update_menu_stick(id, mapped_axis, mapped_value);

        let slot = self.assignments.get(id).copied()?;
        let target_slot = pair_slot.unwrap_or(slot);

        if let Some((virtual_axis, scaled_value)) = sdl_axis_to_virtual(mapped_axis, mapped_value) {
            if let Some(device) = self.virtual_devices.get_mut(target_slot).and_then(|slot| slot.as_mut()) {
                let _ = device.stage_axis(virtual_axis, scaled_value);
            }
        }

        Some((target_slot, mapped_axis, mapped_value))
    }

    /// Routes a motion sensor reading from a physical controller to its assigned DSU slot.
    pub fn handle_sensor(
        &mut self,
        id: &str,
        sensor_type: SensorType,
        data: [f32; 3],
        timestamp_us: u64,
    ) -> Option<(u8, MotionData)> {
        let controller = self.physical_controllers.get(id)?;
        if !controller.connected {
            return None;
        }

        let slot = self.assignments.get(id).copied()?;
        let target_slot = if let Some(pair) = self.find_pair_for(id) {
            let right_connected = self
                .physical_controllers
                .get(&pair.right_id)
                .map(|right| right.connected)
                .unwrap_or(false);

            // Prefer Right Joy-Con IMU when both halves are connected.
            if id == pair.left_id && right_connected {
                return None;
            }
            pair.slot_index
        }
        else {
            slot
        };

        if target_slot >= SLOT_COUNT {
            return None;
        }

        let acc = &mut self.motion_buffers[target_slot];
        match sensor_type {
            SensorType::Accelerometer => {
                acc.accel = [
                    data[0] * METERS_PER_SEC2_TO_G,
                    data[1] * METERS_PER_SEC2_TO_G,
                    data[2] * METERS_PER_SEC2_TO_G,
                ];
            }
            SensorType::Gyroscope => {
                acc.gyro = [
                    data[0] * RAD_TO_DEG,
                    data[1] * RAD_TO_DEG,
                    data[2] * RAD_TO_DEG,
                ];
            }
        }

        let motion = MotionData {
            timestamp_us,
            accel_x: acc.accel[0],
            accel_y: acc.accel[1],
            accel_z: acc.accel[2],
            gyro_pitch: acc.gyro[0],
            gyro_yaw: acc.gyro[1],
            gyro_roll: acc.gyro[2],
        };

        Some((target_slot as u8, motion))
    }

    /// Assigns `controller_id` (or its combined Joy-Con pair) to `slot_index`.
    pub fn assign(
        &mut self,
        controller_id: &str,
        slot_index: usize,
    ) -> Result<Vec<DaemonEvent>, RouterError> {
        self.validate_slot(slot_index)?;
        self.ensure_known_controller(controller_id)?;

        if self.assignments.get(controller_id).copied() == Some(slot_index) {
            return Ok(Vec::new());
        }

        if self.is_slot_occupied(slot_index) {
            self.vacate_slot(slot_index);
        }

        let moving_ids = self.paired_or_single_ids(controller_id);
        let old_slot = self.assignments.get(controller_id).copied();

        if let Some(previous_slot) = old_slot {
            self.clear_slot(previous_slot);
            self.neutralize_virtual_device(previous_slot);
        }

        for moving_id in &moving_ids {
            self.assignments.insert(moving_id.clone(), slot_index);
            if let Some(physical) = self.physical_controllers.get_mut(moving_id) {
                physical.assigned_slot = Some(slot_index);
            }
        }

        let any_connected = moving_ids.iter().any(|id| self.is_connected(id));
        let primary_id = self
            .find_pair_for(controller_id)
            .map(|pair| pair.left_id.clone())
            .unwrap_or_else(|| controller_id.to_string());

        if let Some(pair) = self
            .joycon_pairs
            .iter_mut()
            .find(|pair| pair.contains(controller_id))
        {
            pair.slot_index = slot_index;
        }

        self.slots[slot_index].assigned_physical = Some(primary_id);
        self.slots[slot_index].active = any_connected;
        self.sync_lazy_virtual_pad();
        let _ = self.set_slot_led(slot_index);

        self.dirty = true;
        Ok(vec![self.build_state_update()])
    }

    /// Unassigns `controller_id` from its virtual slot and resets that virtual device.
    pub fn unassign(&mut self, controller_id: &str) -> Result<Vec<DaemonEvent>, RouterError> {
        self.ensure_known_controller(controller_id)?;

        let slot_index = self
            .assignments
            .get(controller_id)
            .copied()
            .ok_or_else(|| RouterError::ControllerNotAssigned {
                controller_id: controller_id.to_string(),
            })?;

        self.vacate_slot(slot_index);
        self.sync_lazy_virtual_pad();
        self.dirty = true;
        Ok(vec![self.build_state_update()])
    }

    /// Swaps the assignments of virtual slots `slot_a` and `slot_b`.
    pub fn swap_slots(
        &mut self,
        slot_a: usize,
        slot_b: usize,
    ) -> Result<Vec<DaemonEvent>, RouterError> {
        self.validate_slot(slot_a)?;
        self.validate_slot(slot_b)?;

        if slot_a == slot_b {
            return Ok(Vec::new());
        }

        let ids_in_a = self.ids_in_slot(slot_a);
        let ids_in_b = self.ids_in_slot(slot_b);

        for id in ids_in_a {
            self.assignments.insert(id.clone(), slot_b);
            if let Some(controller) = self.physical_controllers.get_mut(&id) {
                controller.assigned_slot = Some(slot_b);
            }
        }

        for id in ids_in_b {
            self.assignments.insert(id.clone(), slot_a);
            if let Some(controller) = self.physical_controllers.get_mut(&id) {
                controller.assigned_slot = Some(slot_a);
            }
        }

        for pair in &mut self.joycon_pairs {
            if pair.slot_index == slot_a {
                pair.slot_index = slot_b;
            }
            else if pair.slot_index == slot_b {
                pair.slot_index = slot_a;
            }
        }

        self.slots.swap(slot_a, slot_b);
        self.slots[slot_a].index = slot_a;
        self.slots[slot_b].index = slot_b;

        self.sync_lazy_virtual_pad();
        self.neutralize_virtual_device(slot_a);
        self.neutralize_virtual_device(slot_b);
        let _ = self.set_slot_led(slot_a);
        let _ = self.set_slot_led(slot_b);

        self.dirty = true;
        Ok(vec![self.build_state_update()])
    }

    /// Automatically assigns all connected, unassigned physical controllers
    /// to the first available free slots in deterministic ID order.
    pub fn auto_assign(&mut self) -> Vec<DaemonEvent> {
        let mut unassigned_ids: Vec<String> = self
            .physical_controllers
            .values()
            .filter(|controller| {
                controller.connected && !self.assignments.contains_key(&controller.id)
            })
            .map(|controller| controller.id.clone())
            .collect();

        unassigned_ids.sort();

        for controller_id in unassigned_ids {
            let Some(free_slot) = self.first_free_slot() else {
                break;
            };
            let _ = self.assign(&controller_id, free_slot);
        }

        if self.dirty {
            vec![self.build_state_update()]
        }
        else {
            Vec::new()
        }
    }

    /// Switches a Joy-Con between `Combined`, `SplitLeft`, and `SplitRight` modes.
    pub fn set_joycon_mode(
        &mut self,
        controller_id: &str,
        mode: JoyConMode,
    ) -> Result<Vec<DaemonEvent>, RouterError> {
        let kind = self
            .physical_controllers
            .get(controller_id)
            .map(|controller| controller.kind)
            .ok_or_else(|| RouterError::ControllerNotFound {
                controller_id: controller_id.to_string(),
            })?;

        if !Self::is_joycon_kind(kind) {
            return Err(RouterError::NotAJoyCon {
                controller_id: controller_id.to_string(),
            });
        }

        let result = match mode {
            JoyConMode::Combined => self.combine_joycon(controller_id, kind),
            JoyConMode::SplitLeft | JoyConMode::SplitRight => {
                self.split_joycon(controller_id, mode)
            }
        };
        self.sync_lazy_virtual_pad();
        result
    }

    /// Returns a snapshot of all virtual slots and known physical controllers.
    pub fn get_state(&self) -> (Vec<VirtualSlot>, Vec<PhysicalController>) {
        let slots = self.slots.to_vec();
        let mut controllers: Vec<PhysicalController> =
            self.physical_controllers.values().cloned().collect();
        controllers.sort_by(|left, right| left.id.cmp(&right.id));
        (slots, controllers)
    }

    /// Builds a [`DaemonEvent::StateUpdate`] reflecting current router state.
    pub fn build_state_update(&self) -> DaemonEvent {
        let mut controllers: Vec<PhysicalController> =
            self.physical_controllers.values().cloned().collect();
        controllers.sort_by(|left, right| left.id.cmp(&right.id));
        DaemonEvent::StateUpdate {
            slots: self.slots.clone(),
            physical_controllers: controllers,
        }
    }

    /// Builds [`SlotInfo`] for DSU `ControllerInfo` / `ControllerData` packets for `slot_index`.
    pub fn dsu_slot_info(&self, slot_index: usize) -> SlotInfo {
        let Some(slot) = self.slots.get(slot_index) else {
            return SlotInfo::disconnected();
        };
        let Some(ref primary_id) = slot.assigned_physical else {
            return SlotInfo::disconnected();
        };
        let Some(controller) = self.physical_controllers.get(primary_id) else {
            return SlotInfo::disconnected();
        };
        if !slot.active || !controller.connected {
            return SlotInfo::disconnected();
        }

        let device_model = if controller.has_gyro || controller.has_accelerometer {
            DEVICE_MODEL_FULL_GYRO
        }
        else {
            DEVICE_MODEL_NONE
        };

        let connection_type = match controller.connection_type {
            ConnectionType::Usb => CONNECTION_TYPE_USB,
            ConnectionType::Bluetooth | ConnectionType::Wireless => CONNECTION_TYPE_BLUETOOTH,
            ConnectionType::Unknown => CONNECTION_TYPE_NONE,
        };

        let battery = match controller.battery_level {
            Some(BatteryLevel::Empty) | Some(BatteryLevel::Critical) => BATTERY_DYING,
            Some(BatteryLevel::Low) => BATTERY_LOW,
            Some(BatteryLevel::Medium) => BATTERY_MEDIUM,
            Some(BatteryLevel::High) => BATTERY_HIGH,
            Some(BatteryLevel::Full) | Some(BatteryLevel::Wired) => BATTERY_FULL,
            _ => BATTERY_NONE,
        };

        SlotInfo {
            slot_state: SLOT_STATE_CONNECTED,
            device_model,
            connection_type,
            mac: fake_mac_for_slot(slot_index as u8),
            battery,
        }
    }

    /// Dispatches a [`DaemonCommand`] against the router.
    pub fn handle_command(
        &mut self,
        command: DaemonCommand,
    ) -> Result<Vec<DaemonEvent>, RouterError> {
        match command {
            DaemonCommand::AssignController {
                controller_id,
                slot_index,
            } => self.assign(&controller_id, slot_index),
            DaemonCommand::UnassignController { controller_id } => self.unassign(&controller_id),
            DaemonCommand::SwapSlots { slot_a, slot_b } => self.swap_slots(slot_a, slot_b),
            DaemonCommand::AutoAssign => Ok(self.auto_assign()),
            DaemonCommand::SetJoyConMode {
                controller_id,
                mode,
            } => self.set_joycon_mode(&controller_id, mode),
            DaemonCommand::QueryState => Ok(vec![self.build_state_update()]),
            DaemonCommand::Shutdown => Ok(Vec::new()),
        }
    }

    /// Returns the assigned virtual slot index for `controller_id`, if any.
    pub fn slot_for_controller(&self, controller_id: &str) -> Option<usize> {
        self.assignments.get(controller_id).copied()
    }

    /// Returns all physical controller IDs currently assigned to `slot_index`.
    pub fn ids_in_slot(&self, slot_index: usize) -> Vec<String> {
        self.assignments
            .iter()
            .filter_map(|(id, &slot)| {
                if slot == slot_index {
                    Some(id.clone())
                }
                else {
                    None
                }
            })
            .collect()
    }

    /// Returns and clears the pending state-broadcast dirty flag.
    pub fn take_dirty_flag(&mut self) -> bool {
        let was_dirty = self.dirty;
        self.dirty = false;
        was_dirty
    }

    /// Registers a rumble forwarding callback on virtual device `slot_index`.
    pub fn register_rumble_callback<F>(&mut self, slot_index: usize, callback: F)
    where
        F: Fn(u16, u16, u32) + Send + 'static,
    {
        if let Some(device) = self.virtual_devices.get_mut(slot_index).and_then(|slot| slot.as_mut()) {
            device.set_rumble_callback(Box::new(callback));
        }
    }

    fn validate_slot(&self, slot_index: usize) -> Result<(), RouterError> {
        if slot_index >= SLOT_COUNT {
            return Err(RouterError::InvalidSlot { slot_index });
        }
        Ok(())
    }

    fn ensure_known_controller(&self, controller_id: &str) -> Result<(), RouterError> {
        if self.physical_controllers.contains_key(controller_id)
            || self.assignments.contains_key(controller_id)
        {
            return Ok(());
        }
        Err(RouterError::ControllerNotFound {
            controller_id: controller_id.to_string(),
        })
    }

    fn is_joycon_kind(kind: ControllerKind) -> bool {
        matches!(
            kind,
            ControllerKind::SwitchJoyConLeft | ControllerKind::SwitchJoyConRight
        )
    }

    fn default_split_mode(kind: ControllerKind) -> JoyConMode {
        match kind {
            ControllerKind::SwitchJoyConRight => JoyConMode::SplitRight,
            _ => JoyConMode::SplitLeft,
        }
    }

    fn is_connected(&self, controller_id: &str) -> bool {
        self.physical_controllers
            .get(controller_id)
            .map(|controller| controller.connected)
            .unwrap_or(false)
    }

    /// Plugs or unplugs [`LAZY_VIRTUAL_SLOT_INDEX`]'s virtual pad to match whether a controller is connected to
    /// that slot right now. Cheap and a no-op when nothing changed, so it is called after anything that can
    /// change the slot's state.
    fn sync_lazy_virtual_pad(&mut self) {
        let should_be_plugged = self.slots[LAZY_VIRTUAL_SLOT_INDEX].active;
        let is_plugged = self.virtual_devices[LAZY_VIRTUAL_SLOT_INDEX].is_some();

        if should_be_plugged && !is_plugged {
            match crate::virtual_device::create_platform_gamepad(LAZY_VIRTUAL_SLOT_INDEX) {
                Ok(device) => {
                    self.virtual_devices[LAZY_VIRTUAL_SLOT_INDEX] = Some(device);
                    log::info!("Plugged in virtual slot {} (a controller connected to it)", LAZY_VIRTUAL_SLOT_INDEX + 1);
                }
                Err(error) => {
                    log::warn!("Failed to plug in virtual slot {}: {error}", LAZY_VIRTUAL_SLOT_INDEX + 1);
                }
            }
        }
        else if !should_be_plugged && is_plugged {
            if let Some(mut device) = self.virtual_devices[LAZY_VIRTUAL_SLOT_INDEX].take() {
                let _ = device.destroy();
                log::info!("Unplugged virtual slot {} (nothing connected to it)", LAZY_VIRTUAL_SLOT_INDEX + 1);
            }
        }
    }

    fn first_free_slot(&self) -> Option<usize> {
        (0..SLOT_COUNT).find(|slot_index| !self.is_slot_occupied(*slot_index))
    }

    fn is_slot_occupied(&self, slot_index: usize) -> bool {
        self.assignments
            .values()
            .any(|assigned_slot| *assigned_slot == slot_index)
    }

    fn find_pair_for(&self, controller_id: &str) -> Option<&JoyConPair> {
        self.joycon_pairs
            .iter()
            .find(|pair| pair.contains(controller_id))
    }

    fn paired_or_single_ids(&self, controller_id: &str) -> Vec<String> {
        if let Some(pair) = self.find_pair_for(controller_id) {
            return vec![pair.left_id.clone(), pair.right_id.clone()];
        }
        vec![controller_id.to_string()]
    }

    fn set_slot_led(&mut self, slot_index: usize) -> Result<(), VirtualDeviceError> {
        if let Some(device) = self.virtual_devices.get_mut(slot_index).and_then(|slot| slot.as_mut()) {
            device.set_player_led((slot_index + 1) as u8)?;
        }
        Ok(())
    }

    fn neutralize_virtual_device(&mut self, slot_index: usize) {
        if let Some(device) = self.virtual_devices.get_mut(slot_index).and_then(|slot| slot.as_mut()) {
            let _ = device.reset();
        }
    }

    fn clear_slot(&mut self, slot_index: usize) {
        if slot_index >= SLOT_COUNT {
            return;
        }
        self.slots[slot_index].assigned_physical = None;
        self.slots[slot_index].active = false;
    }

    fn vacate_slot(&mut self, slot_index: usize) {
        if let Some(pair_pos) = self
            .joycon_pairs
            .iter()
            .position(|pair| pair.slot_index == slot_index)
        {
            let pair = self.joycon_pairs.remove(pair_pos);
            for half_id in [&pair.left_id, &pair.right_id] {
                self.assignments.remove(half_id);
                if let Some(controller) = self.physical_controllers.get_mut(half_id) {
                    controller.assigned_slot = None;
                    controller.joycon_mode = Some(Self::default_split_mode(controller.kind));
                    controller.pair_partner_id = None;
                }
            }
            self.clear_slot(slot_index);
            self.neutralize_virtual_device(slot_index);
            return;
        }

        let occupant_ids = self.ids_in_slot(slot_index);
        for occupant_id in &occupant_ids {
            self.assignments.remove(occupant_id);
            if let Some(controller) = self.physical_controllers.get_mut(occupant_id) {
                controller.assigned_slot = None;
            }
        }

        self.clear_slot(slot_index);
        self.neutralize_virtual_device(slot_index);
    }

    fn combine_joycon(
        &mut self,
        controller_id: &str,
        kind: ControllerKind,
    ) -> Result<Vec<DaemonEvent>, RouterError> {
        if self.find_pair_for(controller_id).is_some() {
            return Err(RouterError::AlreadyInMode {
                controller_id: controller_id.to_string(),
                mode: JoyConMode::Combined,
            });
        }

        let partner_kind = match kind {
            ControllerKind::SwitchJoyConLeft => ControllerKind::SwitchJoyConRight,
            ControllerKind::SwitchJoyConRight => ControllerKind::SwitchJoyConLeft,
            _ => {
                return Err(RouterError::NotAJoyCon {
                    controller_id: controller_id.to_string(),
                });
            }
        };

        let mut candidate_partners: Vec<String> = self
            .physical_controllers
            .values()
            .filter(|candidate| {
                candidate.connected
                    && candidate.kind == partner_kind
                    && candidate.id != controller_id
                    && self.find_pair_for(&candidate.id).is_none()
            })
            .map(|candidate| candidate.id.clone())
            .collect();

        candidate_partners.sort();

        let partner_id = candidate_partners
            .into_iter()
            .next()
            .ok_or_else(|| RouterError::NoPartnerJoyCon {
                controller_id: controller_id.to_string(),
            })?;

        let (left_id, right_id) = match kind {
            ControllerKind::SwitchJoyConLeft => (controller_id.to_string(), partner_id),
            ControllerKind::SwitchJoyConRight => (partner_id, controller_id.to_string()),
            _ => unreachable!(),
        };

        let left_slot = self.assignments.get(&left_id).copied();
        let right_slot = self.assignments.get(&right_id).copied();

        let target_slot = match (left_slot, right_slot) {
            (Some(left), Some(right)) => Some(left.min(right)),
            (Some(left), None) => Some(left),
            (None, Some(right)) => Some(right),
            (None, None) => self.first_free_slot(),
        }
        .ok_or(RouterError::NoFreeSlot)?;

        if let Some(previous_right_slot) = right_slot {
            if previous_right_slot != target_slot {
                self.assignments.remove(&right_id);
                self.clear_slot(previous_right_slot);
                self.neutralize_virtual_device(previous_right_slot);
            }
        }

        if let Some(previous_left_slot) = left_slot {
            if previous_left_slot != target_slot {
                self.assignments.remove(&left_id);
                self.clear_slot(previous_left_slot);
                self.neutralize_virtual_device(previous_left_slot);
            }
        }

        self.manually_split_joycons.remove(&left_id);
        self.manually_split_joycons.remove(&right_id);
        self.assignments.insert(left_id.clone(), target_slot);
        self.assignments.insert(right_id.clone(), target_slot);

        if let Some(left_ctrl) = self.physical_controllers.get_mut(&left_id) {
            left_ctrl.joycon_mode = Some(JoyConMode::Combined);
            left_ctrl.pair_partner_id = Some(right_id.clone());
            left_ctrl.assigned_slot = Some(target_slot);
        }
        if let Some(right_ctrl) = self.physical_controllers.get_mut(&right_id) {
            right_ctrl.joycon_mode = Some(JoyConMode::Combined);
            right_ctrl.pair_partner_id = Some(left_id.clone());
            right_ctrl.assigned_slot = Some(target_slot);
        }

        self.joycon_pairs.push(JoyConPair {
            left_id: left_id.clone(),
            right_id: right_id.clone(),
            slot_index: target_slot,
        });

        self.slots[target_slot].assigned_physical = Some(left_id.clone());
        self.slots[target_slot].active = true;
        self.neutralize_virtual_device(target_slot);
        let _ = self.set_slot_led(target_slot);

        self.update_pause_combo_state(&left_id, Some(target_slot));

        self.dirty = true;
        Ok(vec![self.build_state_update()])
    }

    /// Automatically pairs connected unpaired Left and Right Joy-Cons unless explicitly split.
    pub fn auto_combine_unpaired_joycons(&mut self) -> Vec<DaemonEvent> {
        let mut left_ids: Vec<(usize, String)> = self
            .physical_controllers
            .values()
            .filter(|controller| {
                controller.connected
                    && controller.kind == ControllerKind::SwitchJoyConLeft
                    && self.find_pair_for(&controller.id).is_none()
                    && !self.manually_split_joycons.contains(&controller.id)
            })
            .map(|controller| {
                (
                    self.assignments
                        .get(&controller.id)
                        .copied()
                        .unwrap_or(usize::MAX),
                    controller.id.clone(),
                )
            })
            .collect();

        let mut right_ids: Vec<(usize, String)> = self
            .physical_controllers
            .values()
            .filter(|controller| {
                controller.connected
                    && controller.kind == ControllerKind::SwitchJoyConRight
                    && self.find_pair_for(&controller.id).is_none()
                    && !self.manually_split_joycons.contains(&controller.id)
            })
            .map(|controller| {
                (
                    self.assignments
                        .get(&controller.id)
                        .copied()
                        .unwrap_or(usize::MAX),
                    controller.id.clone(),
                )
            })
            .collect();

        left_ids.sort();
        right_ids.sort();

        let pair_count = left_ids.len().min(right_ids.len());
        let mut emitted = Vec::new();
        for index in 0..pair_count {
            let left_id = &left_ids[index].1;
            if let Ok(mut events) = self.combine_joycon(left_id, ControllerKind::SwitchJoyConLeft) {
                emitted.append(&mut events);
            }
        }
        self.sync_lazy_virtual_pad();
        if emitted.len() > 1 {
            return vec![self.build_state_update()];
        }
        emitted
    }

    /// Records a menu button transition for `id` and reports the controller's new menu state if it changed.
    fn update_menu_button(&mut self, id: &str, button: Button, pressed: bool) {
        let Some(bit) = menu_bit_for_button(button) else {
            return;
        };
        let entry = self.menu_buttons.entry(id.to_string()).or_insert(0);
        if pressed {
            *entry |= bit;
        }
        else {
            *entry &= !bit;
        }
        self.emit_menu_input(id);
    }

    /// Records a (mapped) left-stick movement for `id` as menu directions.
    fn update_menu_stick(&mut self, id: &str, axis: Axis, value: i16) {
        let previous = self.menu_sticks.get(id).copied().unwrap_or(0);
        let next = menu_stick_bits(previous, axis, value);
        if next == previous {
            return;
        }
        self.menu_sticks.insert(id.to_string(), next);
        self.emit_menu_input(id);
    }

    /// Reports the merged menu state of `id` (both halves of a combined Joy-Con pair) when it changed.
    fn emit_menu_input(&mut self, id: &str) {
        let ids = self.paired_or_single_ids(id);
        let key = ids.first().cloned().unwrap_or_else(|| id.to_string());
        let mask = ids.iter().fold(0u32, |mask, member| {
            mask | self.menu_buttons.get(member).copied().unwrap_or(0)
                | self.menu_sticks.get(member).copied().unwrap_or(0)
        });
        let previous = self.menu_reported.get(&key).copied().unwrap_or(0);
        if mask == previous {
            return;
        }
        if mask == 0 {
            self.menu_reported.remove(&key);
        }
        else {
            self.menu_reported.insert(key.clone(), mask);
        }
        let slot_index = self.assignments.get(&key).copied();
        let names = menu_button_names(mask);
        for callback in &self.menu_input_callbacks {
            callback(key.clone(), slot_index, names.clone());
        }
    }

    fn update_pause_combo_state(&mut self, trigger_id: &str, trigger_slot: Option<usize>) {
        let single_active = self.physical_controllers.values().any(|controller| {
            controller.connected
                && self
                    .held_back_start
                    .get(&controller.id)
                    .map(|&(back, start)| back && start)
                    .unwrap_or(false)
        });

        let pair_active = self.joycon_pairs.iter().any(|pair| {
            let left_connected = self.is_connected(&pair.left_id);
            let right_connected = self.is_connected(&pair.right_id);
            if !left_connected && !right_connected {
                return false;
            }
            let (left_back, left_start) = self
                .held_back_start
                .get(&pair.left_id)
                .copied()
                .unwrap_or((false, false));
            let (right_back, right_start) = self
                .held_back_start
                .get(&pair.right_id)
                .copied()
                .unwrap_or((false, false));
            (left_back || right_back) && (left_start || right_start)
        });

        let now_active = single_active || pair_active;
        if now_active != self.pause_combo_active {
            self.pause_combo_active = now_active;
            for callback in &self.pause_combo_callbacks {
                callback(trigger_id.to_string(), trigger_slot, now_active);
            }
        }
    }

    fn split_joycon(
        &mut self,
        controller_id: &str,
        requested_mode: JoyConMode,
    ) -> Result<Vec<DaemonEvent>, RouterError> {
        let Some(pair_index) = self
            .joycon_pairs
            .iter()
            .position(|pair| pair.contains(controller_id))
        else {
            if let Some(controller) = self.physical_controllers.get_mut(controller_id) {
                if controller.joycon_mode == Some(requested_mode) {
                    return Err(RouterError::AlreadyInMode {
                        controller_id: controller_id.to_string(),
                        mode: requested_mode,
                    });
                }
                controller.joycon_mode = Some(requested_mode);
                self.dirty = true;
                return Ok(vec![self.build_state_update()]);
            }
            return Err(RouterError::ControllerNotFound {
                controller_id: controller_id.to_string(),
            });
        };

        let pair = self.joycon_pairs.remove(pair_index);
        let shared_slot = pair.slot_index;

        self.manually_split_joycons.insert(pair.left_id.clone());
        self.manually_split_joycons.insert(pair.right_id.clone());

        self.assignments.insert(pair.left_id.clone(), shared_slot);
        if let Some(left_ctrl) = self.physical_controllers.get_mut(&pair.left_id) {
            left_ctrl.joycon_mode = Some(JoyConMode::SplitLeft);
            left_ctrl.pair_partner_id = None;
            left_ctrl.assigned_slot = Some(shared_slot);
        }

        self.slots[shared_slot].assigned_physical = Some(pair.left_id.clone());
        self.slots[shared_slot].active = self.is_connected(&pair.left_id);
        self.neutralize_virtual_device(shared_slot);
        let _ = self.set_slot_led(shared_slot);

        self.assignments.remove(&pair.right_id);
        if let Some(new_slot) = self.first_free_slot() {
            self.assignments.insert(pair.right_id.clone(), new_slot);
            if let Some(right_ctrl) = self.physical_controllers.get_mut(&pair.right_id) {
                right_ctrl.joycon_mode = Some(JoyConMode::SplitRight);
                right_ctrl.pair_partner_id = None;
                right_ctrl.assigned_slot = Some(new_slot);
            }
            self.slots[new_slot].assigned_physical = Some(pair.right_id.clone());
            self.slots[new_slot].active = self.is_connected(&pair.right_id);
            let _ = self.set_slot_led(new_slot);
        }
        else if let Some(right_ctrl) = self.physical_controllers.get_mut(&pair.right_id) {
            right_ctrl.joycon_mode = Some(JoyConMode::SplitRight);
            right_ctrl.pair_partner_id = None;
            right_ctrl.assigned_slot = None;
        }

        self.update_pause_combo_state(controller_id, Some(shared_slot));

        self.dirty = true;
        Ok(vec![self.build_state_update()])
    }

    /// Maps buttons from a paired Joy-Con into the merged virtual gamepad layout.
    fn map_combined_joycon_button(
        pair: &JoyConPair,
        controller_id: &str,
        button: Button,
    ) -> Option<Button> {
        if controller_id == pair.left_id {
            match button {
                Button::DPadUp
                | Button::DPadDown
                | Button::DPadLeft
                | Button::DPadRight
                | Button::LeftShoulder
                | Button::LeftStick
                | Button::Back
                | Button::Misc1
                | Button::Paddle1
                | Button::Paddle2 => Some(button),
                _ => None,
            }
        }
        else if controller_id == pair.right_id {
            match button {
                Button::A
                | Button::B
                | Button::X
                | Button::Y
                | Button::RightShoulder
                | Button::RightStick
                | Button::Start
                | Button::Paddle3
                | Button::Paddle4 => Some(button),
                Button::Paddle1 => Some(Button::Paddle3),
                Button::Paddle2 => Some(Button::Paddle4),
                _ => None,
            }
        }
        else {
            None
        }
    }

    /// Maps axes from a paired Joy-Con into the merged virtual gamepad layout.
    fn map_combined_joycon_axis(
        pair: &JoyConPair,
        controller_id: &str,
        axis: Axis,
    ) -> Option<Axis> {
        if controller_id == pair.left_id {
            match axis {
                Axis::LeftX | Axis::LeftY | Axis::TriggerLeft => Some(axis),
                _ => None,
            }
        }
        else if controller_id == pair.right_id {
            match axis {
                Axis::RightX | Axis::RightY | Axis::TriggerRight => Some(axis),
                Axis::LeftX => Some(Axis::RightX),
                Axis::LeftY => Some(Axis::RightY),
                Axis::TriggerLeft => Some(Axis::TriggerRight),
            }
        }
        else {
            None
        }
    }

    /// Maps a standalone horizontal Joy-Con's buttons into standard virtual pad layout.
    fn map_split_joycon_button(mode: JoyConMode, button: Button) -> Button {
        match mode {
            JoyConMode::Combined => button,
            JoyConMode::SplitLeft => match button {
                Button::DPadLeft => Button::A,
                Button::DPadDown => Button::B,
                Button::DPadUp => Button::X,
                Button::DPadRight => Button::Y,
                Button::Paddle2 => Button::LeftShoulder,
                Button::Paddle4 => Button::RightShoulder,
                Button::Back => Button::Start,
                other => other,
            },
            JoyConMode::SplitRight => match button {
                // With SDL_JOYSTICK_HIDAPI_VERTICAL_JOY_CONS=1 and USE_BUTTON_LABELS=0:
                // East(Switch A)->B, South(Switch B)->A, West(Switch Y)->X, North(Switch X)->Y.
                // Rotating Right Joy-Con 90 degrees CW turns East->South(A), South->West(X),
                // West->North(Y), North->East(B); SL=Paddle3->LeftShoulder, SR=Paddle1->RightShoulder.
                Button::B => Button::A,
                Button::A => Button::X,
                Button::X => Button::Y,
                Button::Y => Button::B,
                Button::Paddle3 => Button::LeftShoulder,
                Button::Paddle1 => Button::RightShoulder,
                other => other,
            },
        }
    }

    /// Maps a standalone horizontal Joy-Con's stick axes (rotated 90 degrees).
    fn map_split_joycon_axis(mode: JoyConMode, axis: Axis, value: i16) -> (Axis, i16) {
        let negated = value.saturating_neg();
        match mode {
            JoyConMode::Combined => (axis, value),
            JoyConMode::SplitLeft => match axis {
                Axis::LeftX => (Axis::LeftY, negated),
                Axis::LeftY => (Axis::LeftX, value),
                other => (other, value),
            },
            JoyConMode::SplitRight => match axis {
                Axis::LeftX | Axis::RightX => (Axis::LeftY, value),
                Axis::LeftY | Axis::RightY => (Axis::LeftX, negated),
                other => (other, value),
            },
        }
    }
}

/// Bit in the menu mask for a (mapped) SDL button, if it is one the menus use.
fn menu_bit_for_button(button: Button) -> Option<u32> {
    let index = match button {
        Button::A => 0,
        Button::B => 1,
        Button::X => 2,
        Button::Y => 3,
        Button::Back => 4,
        Button::Start => 5,
        Button::LeftShoulder => 6,
        Button::RightShoulder => 7,
        Button::DPadUp => 8,
        Button::DPadDown => 9,
        Button::DPadLeft => 10,
        Button::DPadRight => 11,
        Button::LeftStick => 12,
        Button::RightStick => 13,
        _ => return None,
    };
    Some(1 << index)
}

/// Names of the buttons set in a menu mask, in [`MENU_BUTTON_NAMES`] order.
fn menu_button_names(mask: u32) -> Vec<String> {
    MENU_BUTTON_NAMES
        .iter()
        .enumerate()
        .filter(|(index, _)| mask & (1 << index) != 0)
        .map(|(_, name)| (*name).to_string())
        .collect()
}

/// Updates the left-stick direction bits (`up`/`down`/`left`/`right`) for one axis sample, with hysteresis.
/// SDL's Y axis is positive downwards.
fn menu_stick_bits(previous: u32, axis: Axis, value: i16) -> u32 {
    let (negative_bit, positive_bit) = match axis {
        Axis::LeftX => (1u32 << 10, 1u32 << 11),
        Axis::LeftY => (1u32 << 8, 1u32 << 9),
        _ => return previous,
    };
    let value = value as i32;
    let mut next = previous;
    for (bit, deflection) in [(negative_bit, -value), (positive_bit, value)] {
        let held = previous & bit != 0;
        let on = if held { deflection >= MENU_STICK_RELEASE } else { deflection >= MENU_STICK_ENGAGE };
        if on {
            next |= bit;
        }
        else {
            next &= !bit;
        }
    }
    next
}

/// Converts an SDL2 `Button` into our virtual gamepad button enum.
fn sdl_button_to_virtual(button: Button) -> Option<VirtualButton> {
    match button {
        Button::A => Some(VirtualButton::A),
        Button::B => Some(VirtualButton::B),
        Button::X => Some(VirtualButton::X),
        Button::Y => Some(VirtualButton::Y),
        Button::DPadUp => Some(VirtualButton::DPadUp),
        Button::DPadDown => Some(VirtualButton::DPadDown),
        Button::DPadLeft => Some(VirtualButton::DPadLeft),
        Button::DPadRight => Some(VirtualButton::DPadRight),
        Button::LeftShoulder => Some(VirtualButton::LeftShoulder),
        Button::RightShoulder => Some(VirtualButton::RightShoulder),
        Button::LeftStick => Some(VirtualButton::LeftStick),
        Button::RightStick => Some(VirtualButton::RightStick),
        Button::Start => Some(VirtualButton::Start),
        Button::Back => Some(VirtualButton::Back),
        Button::Guide => Some(VirtualButton::Guide),
        _ => None,
    }
}

/// Converts an SDL2 `Axis` and `i16` value into a [`VirtualAxis`] and scaled value.
fn sdl_axis_to_virtual(axis: Axis, value: i16) -> Option<(VirtualAxis, i32)> {
    match axis {
        Axis::LeftX => Some((VirtualAxis::LeftStickX, value as i32)),
        Axis::LeftY => Some((VirtualAxis::LeftStickY, value as i32)),
        Axis::RightX => Some((VirtualAxis::RightStickX, value as i32)),
        Axis::RightY => Some((VirtualAxis::RightStickY, value as i32)),
        Axis::TriggerLeft => {
            let scaled = ((value.max(0) as i32) * 255) / 32767;
            Some((VirtualAxis::LeftTrigger, scaled))
        }
        Axis::TriggerRight => {
            let scaled = ((value.max(0) as i32) * 255) / 32767;
            Some((VirtualAxis::RightTrigger, scaled))
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use super::*;

    #[test]
    fn auto_assigns_new_controllers_to_first_free_slot() {
        let mut router = InputRouter::new_headless();

        let events_one = router.handle_controller_added(ControllerDescriptor::basic(
            "pad-1",
            "Xbox Series X Controller",
            MICROSOFT_VENDOR_ID,
            0x0B12,
        ));
        assert_eq!(router.slot_for_controller("pad-1"), Some(0));
        assert!(events_one
            .iter()
            .any(|event| matches!(event, DaemonEvent::StateUpdate { .. })));

        router.handle_controller_added(ControllerDescriptor::basic(
            "pad-2",
            "DualSense Wireless Controller",
            SONY_VENDOR_ID,
            0x0CE6,
        ));
        assert_eq!(router.slot_for_controller("pad-2"), Some(1));
    }

    #[test]
    fn disconnect_keeps_slot_alive_neutral_and_reconnect_resumes() {
        let mut router = InputRouter::new_headless();
        router.handle_controller_added(ControllerDescriptor::basic(
            "pad-1",
            "Xbox Controller",
            MICROSOFT_VENDOR_ID,
            0x02EA,
        ));
        assert_eq!(
            router.handle_button("pad-1", Button::A, true),
            Some((0, Button::A, true))
        );

        let removed_events = router.handle_controller_removed("pad-1");
        assert!(removed_events
            .iter()
            .any(|event| matches!(event, DaemonEvent::ControllerDisconnected { controller_id } if controller_id == "pad-1")));
        assert_eq!(router.slot_for_controller("pad-1"), Some(0));
        assert_eq!(router.handle_button("pad-1", Button::A, true), None);

        // A second controller must not steal the preserved slot 0.
        router.handle_controller_added(ControllerDescriptor::basic(
            "pad-2",
            "Xbox Controller 2",
            MICROSOFT_VENDOR_ID,
            0x02EA,
        ));
        assert_eq!(router.slot_for_controller("pad-2"), Some(1));

        // Reconnecting pad-1 resumes routing on slot 0.
        router.handle_controller_added(ControllerDescriptor::basic(
            "pad-1",
            "Xbox Controller",
            MICROSOFT_VENDOR_ID,
            0x02EA,
        ));
        assert_eq!(
            router.handle_button("pad-1", Button::A, true),
            Some((0, Button::A, true))
        );
    }

    #[test]
    fn lazy_virtual_slot_plugs_in_only_while_a_controller_is_connected_to_it() {
        let mut router = InputRouter::new_headless();
        // Like production boot: the lazy slot starts unplugged
        router.virtual_devices[LAZY_VIRTUAL_SLOT_INDEX] = None;

        router.handle_controller_added(ControllerDescriptor::basic("pad-1", "Xbox Controller", MICROSOFT_VENDOR_ID, 0x02EA));
        assert!(router.virtual_devices[LAZY_VIRTUAL_SLOT_INDEX].is_none(), "slot 1 is used first, the lazy slot stays unplugged");

        router.assign("pad-1", LAZY_VIRTUAL_SLOT_INDEX).unwrap();
        assert!(router.virtual_devices[LAZY_VIRTUAL_SLOT_INDEX].is_some());

        router.handle_controller_removed("pad-1");
        assert!(router.virtual_devices[LAZY_VIRTUAL_SLOT_INDEX].is_none());
    }

    #[test]
    fn intercepts_home_button_and_invokes_callbacks() {
        let mut router = InputRouter::new_headless();
        let captured = Arc::new(Mutex::new(Vec::new()));
        let captured_clone = Arc::clone(&captured);

        router.on_home_button(move |id, slot| {
            captured_clone.lock().unwrap().push((id, slot));
        });

        router.handle_controller_added(ControllerDescriptor::basic(
            "pad-1",
            "Pro Controller",
            NINTENDO_VENDOR_ID,
            SWITCH_PRO_PRODUCT_ID,
        ));

        assert!(InputRouter::is_home_button(Button::Guide));
        assert!(!InputRouter::is_home_button(Button::Start));

        assert_eq!(router.handle_button("pad-1", Button::Guide, true), None);
        assert_eq!(router.handle_button("pad-1", Button::Guide, false), None);

        let calls = captured.lock().unwrap();
        assert_eq!(calls.as_slice(), &[("pad-1".to_string(), Some(0))]);
    }

    #[test]
    fn combines_and_splits_joycons() {
        let mut router = InputRouter::new_headless();
        router.handle_controller_added(ControllerDescriptor::basic(
            "jc-left",
            "Nintendo Switch Joy-Con (L)",
            NINTENDO_VENDOR_ID,
            JOYCON_LEFT_PRODUCT_ID,
        ));
        router.handle_controller_added(ControllerDescriptor::basic(
            "jc-right",
            "Nintendo Switch Joy-Con (R)",
            NINTENDO_VENDOR_ID,
            JOYCON_RIGHT_PRODUCT_ID,
        ));

        assert_eq!(router.slot_for_controller("jc-left"), Some(0));
        assert_eq!(router.slot_for_controller("jc-right"), Some(1));

        router
            .set_joycon_mode("jc-left", JoyConMode::Combined)
            .expect("combine should succeed");

        assert_eq!(router.slot_for_controller("jc-left"), Some(0));
        assert_eq!(router.slot_for_controller("jc-right"), Some(0));

        assert_eq!(
            router.handle_button("jc-left", Button::DPadUp, true),
            Some((0, Button::DPadUp, true))
        );
        assert_eq!(router.handle_button("jc-left", Button::A, true), None);
        assert_eq!(
            router.handle_axis("jc-left", Axis::LeftX, 12000),
            Some((0, Axis::LeftX, 12000))
        );

        assert_eq!(
            router.handle_button("jc-right", Button::A, true),
            Some((0, Button::A, true))
        );
        assert_eq!(router.handle_button("jc-right", Button::DPadUp, true), None);
        assert_eq!(
            router.handle_axis("jc-right", Axis::LeftX, -8000),
            Some((0, Axis::RightX, -8000))
        );

        router
            .set_joycon_mode("jc-right", JoyConMode::SplitRight)
            .expect("split should succeed");
        assert_eq!(router.slot_for_controller("jc-left"), Some(0));
        assert_eq!(router.slot_for_controller("jc-right"), Some(1));
    }

    #[test]
    fn swaps_and_validates_slots() {
        let mut router = InputRouter::new_headless();
        router.handle_controller_added(ControllerDescriptor::basic(
            "pad-a",
            "Pad A",
            MICROSOFT_VENDOR_ID,
            0x02EA,
        ));
        router.handle_controller_added(ControllerDescriptor::basic(
            "pad-b",
            "Pad B",
            MICROSOFT_VENDOR_ID,
            0x02EA,
        ));

        router.swap_slots(0, 1).expect("swap should succeed");
        assert_eq!(router.slot_for_controller("pad-a"), Some(1));
        assert_eq!(router.slot_for_controller("pad-b"), Some(0));

        assert_eq!(
            router.swap_slots(0, SLOT_COUNT),
            Err(RouterError::InvalidSlot {
                slot_index: SLOT_COUNT
            })
        );
    }

    #[test]
    fn excludes_real_wiimotes_from_virtual_routing() {
        assert!(InputRouter::is_excluded_wiimote(
            NINTENDO_VENDOR_ID,
            WIIMOTE_PRODUCT_ID,
            "Nintendo Wii Remote"
        ));
        assert!(InputRouter::is_excluded_wiimote(
            NINTENDO_VENDOR_ID,
            WIIMOTE_PLUS_PRODUCT_ID,
            "Nintendo RVL-CNT-01-TR"
        ));
        assert!(!InputRouter::is_excluded_wiimote(
            NINTENDO_VENDOR_ID,
            SWITCH_PRO_PRODUCT_ID,
            "Pro Controller"
        ));
    }

    #[test]
    fn auto_combines_joycons_onto_lowest_slot_even_if_right_connects_first() {
        let mut router = InputRouter::new_headless();
        router.handle_controller_added(ControllerDescriptor::basic(
            "jc-right",
            "Nintendo Switch Joy-Con (R)",
            NINTENDO_VENDOR_ID,
            JOYCON_RIGHT_PRODUCT_ID,
        ));
        router.handle_controller_added(ControllerDescriptor::basic(
            "jc-left",
            "Nintendo Switch Joy-Con (L)",
            NINTENDO_VENDOR_ID,
            JOYCON_LEFT_PRODUCT_ID,
        ));

        let events = router.auto_combine_unpaired_joycons();
        assert!(!events.is_empty());
        assert_eq!(router.slot_for_controller("jc-left"), Some(0));
        assert_eq!(router.slot_for_controller("jc-right"), Some(0));
        let (slots, controllers) = router.get_state();
        assert!(slots[0].active);
        assert!(!slots[1].active);
        let left = controllers.iter().find(|c| c.id == "jc-left").unwrap();
        let right = controllers.iter().find(|c| c.id == "jc-right").unwrap();
        assert_eq!(left.joycon_mode, Some(JoyConMode::Combined));
        assert_eq!(right.joycon_mode, Some(JoyConMode::Combined));
        assert_eq!(left.pair_partner_id.as_deref(), Some("jc-right"));
        assert_eq!(right.pair_partner_id.as_deref(), Some("jc-left"));

        // Explicit split must opt out of auto-recombine until unplug or manual combine.
        router
            .set_joycon_mode("jc-left", JoyConMode::SplitLeft)
            .expect("split should succeed");
        assert!(router.auto_combine_unpaired_joycons().is_empty());
        assert_eq!(router.slot_for_controller("jc-left"), Some(0));
        assert_eq!(router.slot_for_controller("jc-right"), Some(1));
    }

    #[test]
    fn emits_pause_combo_on_back_plus_start_across_pad_or_combined_joycons() {
        let mut router = InputRouter::new_headless();
        let captured = Arc::new(Mutex::new(Vec::new()));
        let captured_clone = Arc::clone(&captured);
        router.on_pause_combo(move |id, slot, held| {
            captured_clone.lock().unwrap().push((id, slot, held));
        });

        router.handle_controller_added(ControllerDescriptor::basic(
            "jc-left",
            "Nintendo Switch Joy-Con (L)",
            NINTENDO_VENDOR_ID,
            JOYCON_LEFT_PRODUCT_ID,
        ));
        router.handle_controller_added(ControllerDescriptor::basic(
            "jc-right",
            "Nintendo Switch Joy-Con (R)",
            NINTENDO_VENDOR_ID,
            JOYCON_RIGHT_PRODUCT_ID,
        ));
        router.auto_combine_unpaired_joycons();

        router.handle_button("jc-left", Button::Back, true);
        assert!(captured.lock().unwrap().is_empty());

        router.handle_button("jc-right", Button::Start, true);
        router.handle_button("jc-right", Button::Start, false);

        let recorded = captured.lock().unwrap();
        assert_eq!(
            recorded.as_slice(),
            &[
                ("jc-right".to_string(), Some(0), true),
                ("jc-right".to_string(), Some(0), false),
            ]
        );
    }

    #[test]
    fn a_present_controller_takes_over_a_slot_only_reserved_by_gone_ones() {
        let mut router = InputRouter::new_headless();
        // A wired pad without a serial number, replugged: before stable path ids every reconnect was a new id
        for n in 0..4 {
            let id = format!("sdl:045e:028e:Xbox 360 Controller:{n}");
            router.handle_controller_added(ControllerDescriptor::basic(&id, "Xbox 360 Controller", 0x045E, 0x028E));
            router.handle_controller_removed(&id);
        }
        assert!(router.first_free_slot().is_none());
        let id = "sdl:045e:028e:Xbox 360 Controller:4";
        router.handle_controller_added(ControllerDescriptor::basic(id, "Xbox 360 Controller", 0x045E, 0x028E));
        assert_eq!(router.slot_for_controller(id), Some(0));
        // the old per-connection id that held it is forgotten
        assert!(!router.physical_controllers.contains_key("sdl:045e:028e:Xbox 360 Controller:0"));

        // A slot held by a connected controller is never taken
        let mut full = InputRouter::new_headless();
        for n in 0..4 {
            full.handle_controller_added(ControllerDescriptor::basic(format!("pad-{n}"), "Pad", 0x1234, 0x0001));
        }
        full.handle_controller_added(ControllerDescriptor::basic("pad-5", "Pad", 0x1234, 0x0001));
        assert_eq!(full.slot_for_controller("pad-5"), None);
    }

    #[test]
    fn reclaim_prefers_the_slot_of_the_same_kind_of_controller() {
        let mut router = InputRouter::new_headless();
        router.handle_controller_added(ControllerDescriptor::basic("ds4", "PS4 Controller", SONY_VENDOR_ID, 0x09CC));
        router.handle_controller_added(ControllerDescriptor::basic("x1", "Xbox 360 Controller", 0x045E, 0x028E));
        router.handle_controller_added(ControllerDescriptor::basic("pro", "Pro Controller", NINTENDO_VENDOR_ID, SWITCH_PRO_PRODUCT_ID));
        router.handle_controller_added(ControllerDescriptor::basic("gen", "Generic", 0x1111, 0x2222));
        for id in ["ds4", "x1", "pro", "gen"] {
            router.handle_controller_removed(id);
        }
        router.handle_controller_added(ControllerDescriptor::basic("x2", "Xbox 360 Controller", 0x045E, 0x028E));
        assert_eq!(router.slot_for_controller("x2"), Some(1));
        // a serial-based id keeps its record (it can come back) but no longer holds the slot
        assert_eq!(router.slot_for_controller("x1"), None);
        assert!(router.physical_controllers.contains_key("x1"));
    }

    #[test]
    fn reports_menu_buttons_and_stick_directions_on_change_only() {
        let mut router = InputRouter::new_headless();
        let seen: Arc<Mutex<Vec<(String, Option<usize>, Vec<String>)>>> = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&seen);
        router.on_menu_input(move |id, slot, buttons| sink.lock().unwrap().push((id, slot, buttons)));
        router.handle_controller_added(ControllerDescriptor::basic("pad", "Pad", 0x1234, 0x0001));

        router.handle_button("pad", Button::A, true);
        router.handle_button("pad", Button::A, true);
        router.handle_axis("pad", Axis::LeftY, -20_000);
        router.handle_axis("pad", Axis::LeftY, -13_000); // still up (hysteresis)
        router.handle_axis("pad", Axis::LeftY, -5_000);
        router.handle_button("pad", Button::A, false);
        router.handle_axis("pad", Axis::RightX, 30_000); // not a menu direction
        router.handle_button("pad", Button::Guide, true); // Home has its own event

        let seen = seen.lock().unwrap();
        let masks: Vec<Vec<String>> = seen.iter().map(|(_, _, buttons)| buttons.clone()).collect();
        assert_eq!(
            masks,
            vec![
                vec!["a".to_string()],
                vec!["a".to_string(), "up".to_string()],
                vec!["a".to_string()],
                Vec::<String>::new(),
            ]
        );
        assert!(seen.iter().all(|(id, slot, _)| id == "pad" && *slot == Some(0)));
    }

    #[test]
    fn menu_input_works_without_a_slot_and_releases_on_disconnect() {
        let mut router = InputRouter::new_headless();
        let seen: Arc<Mutex<Vec<Vec<String>>>> = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&seen);
        router.on_menu_input(move |_, _, buttons| sink.lock().unwrap().push(buttons));
        for n in 0..5 {
            router.handle_controller_added(ControllerDescriptor::basic(format!("pad-{n}"), "Pad", 0x1234, 0x0001));
        }
        assert_eq!(router.slot_for_controller("pad-4"), None);
        router.handle_button("pad-4", Button::B, true);
        router.handle_controller_removed("pad-4");
        assert_eq!(*seen.lock().unwrap(), vec![vec!["b".to_string()], Vec::<String>::new()]);
    }

    #[test]
    fn handle_command_accepts_shutdown() {
        let mut router = InputRouter::new_headless();
        let events = router
            .handle_command(DaemonCommand::Shutdown)
            .expect("shutdown command should succeed");
        assert!(events.is_empty());
    }
}
