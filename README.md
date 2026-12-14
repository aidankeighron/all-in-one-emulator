# Emulator Menu

A Wii-style menu that launches your games in Dolphin (Wii/GameCube) and Ryujinx (Switch). Emulators are installed from inside the menu as Flatpaks, so there is
no Docker and no per-emulator setup. Drop games (or `.zip`, `.rar` or `.7z` files) into your ROMs folder and play.

# Windows

The menu runs on Windows too. The differences from Linux:

- **Emulators:** press **Install** next to Ryujinx in Settings -> Games. The menu finds the newest Windows release,
  downloads the zip and unpacks it into the emulators folder (`%APPDATA%\all-in-one-emulator\emulators\ryujinx`),
  where it is found automatically; **Remove** deletes that copy again. Sources are listed in `emulators.json`
  (`windows.release`) and tried in order, because a project's download server can be down: Ryujinx's releases API
  on its own Forgejo (`git.ryujinx.app`), then its update server. If both fail, the progress line says why for
  each. Then either download the zip yourself and unzip it into its own folder inside the emulators folder (**Open
  folder** opens it), press **Locate** and choose the program (`Dolphin.exe`, `Ryujinx.exe`), or put a direct zip (or the path of a zip you downloaded, like `C:\Users\you\Downloads\ryujinx-win_x64.zip`)
  address in `config.json` and press **Install** again:
  `{ "emulatorUrls": { "ryujinx": "https://example.com/ryujinx-win_x64.zip" } }`.
  Dolphin has no release feed the menu can read, so it keeps a **Download** button to its website, then
  unzip it or use **Locate**. The menu also looks in the usual places such as `C:\Dolphin-x64`. The Ryujinx source
  (the project's release feed at `git.ryujinx.app`, asset `win_x64.zip`) was checked against the live server on 2026-12-10.
  Dolphin publishes `.7z` files and no feed, so it stays a manual download. If **Install** says it could not reach a source,
  use the manual routes above.
- **Save slots and cloud saves work the same.** They use the emulator's data in `%APPDATA%` (or the folder beside a
  portable copy). Open each emulator once first so it creates its folders. Cloud saves need
  [Git for Windows](https://git-scm.com/download/win), signed in so that `git push` works.
- **Controllers:** when `virtualpad-daemon` is active (via ViGEmBus on Windows or `uinput` on Linux), physical controllers
  including Dual Joy-Cons (auto-combined into one controller and split/rejoined from the menu) are routed to four persistent
  virtual `Xbox 360 Controller` slots while motion is forwarded over DSU (`127.0.0.1:26760`). On Windows, the daemon filters
  its own ViGEmBus PnP child devices (`cfgmgr32`) and unplugs them cleanly over IPC `Shutdown` when quitting or relaunching so
  virtual pads never appear as ghost controllers, while creating virtual slots in RawInput-consistent order for Dolphin and Ryujinx.
  Ryujinx configures `Player1`..`Player4` in Docked mode and `Handheld` when `docked_mode` is disabled (cleaning up stale or
  mismatched `Handheld` / `Player1` entries across modes); Dolphin leaves real Wii Remotes and GameCube adapters untouched.
  Without the daemon, the Windows fallback uses XInput for Xbox pads and SDL for others.
- **The Back + Start pause menu works on Windows too.** When `virtualpad-daemon` is running, holding **Back + Start**
  (**− + +** across Switch controllers and combined Joy-Con pairs) pauses and freezes the game via daemon IPC without polling
  controllers in a background browser window; the hidden pause/watch windows never drive the home game grid.
- **Game library:** a Windows computer can browse and download games from the Linux host the same way. Hosting from
  Windows also works, but Windows Firewall will ask to allow it.
- **Build a program you can pin to the taskbar** on a Windows machine (needs [Node.js](https://nodejs.org) 18 or newer):
  ```
  npm install
  npm run build
  ```
  This writes two files to `dist/`: `Emulator-Menu-Setup-<version>.exe` (run it once: it installs the menu for your user,
  adds Start menu and desktop shortcuts and starts it) and `Emulator-Menu-Portable-<version>.exe` (runs without installing).
  To pin it, start the menu, right-click its icon on the taskbar and choose **Pin to taskbar**; the installer's Start menu entry
  can be pinned too. Press **F11** for full screen, or start it with `--fullscreen`. `npm run dist:win` builds only the portable
  file. The program has to be built on the system it is for, so building it on Linux needs Wine.

  **Every build gets its own version.** The `version` in `package.json` is `major.minor.patch` and names the files, so raise it
  *before* building, never after:

  | Part | Raise it for |
  |---|---|
  | patch (`1.1.0` -> `1.1.1`) | bug fixes only |
  | minor (`1.1.0` -> `1.2.0`) | new or extended features |
  | major (`1.1.0` -> `2.0.0`) | changes to how the menu works as a whole |

  Then delete the old `Emulator-Menu-*.exe` (and `.exe.blockmap`) from `dist/` so only the version you just built is there and
  there is no doubt which file is the new one. `dist/` is not in git, so nothing is committed either way. Every build also
  writes `ui/build-info.json` with the version, an incrementing build number, and the build timestamp, shown under
  **Settings -> System -> Software & Build** (and in the Settings header/footer).

  Do not run the tests on Windows. Most of them are written for Linux (`/proc`, `flatpak`, `bluetoothctl`, sysfs), so they fail
  for reasons that say nothing about the build, and `test/e2e-controllers.test.js` cannot fake an emulator on Windows: it starts
  the real Ryujinx instead. Run `npm test` on Linux.

# Kiosk mode (Ubuntu)

Kiosk mode makes the computer turn on, sign in **by itself with no password**, and open the menu full screen, with no lock
screen, screen blanking or sleep. Turn it on from **Settings -> System -> Turn on kiosk mode** (run the menu as the
app: `npm start` or the AppImage). It asks for the administrator password **once**, because it has to change the sign-in
screen's settings, and it does three things:

1. Automatic sign-in for your user in GDM (Ubuntu's sign-in screen; LightDM works too). The menu edits only a marked block
   in `/etc/gdm3/custom.conf` and keeps the original as `custom.conf.emulator-menu.bak`.
2. An autostart entry, `~/.config/autostart/emulator-menu.desktop`, that starts the menu when the desktop comes up.
3. The desktop's screen lock, idle screen-off and sleep are switched off (the old values are saved and put back).

**Getting out again:** **Settings -> System -> Leave kiosk mode** undoes all three (the next start asks for the password
again). **Close menu** quits the menu to the desktop without changing anything. From a terminal you can also remove
`~/.config/autostart/emulator-menu.desktop`, or set automatic login off in Ubuntu's **Settings -> Users**. If the menu
cannot be reached at all, press Ctrl+Alt+F3 for a text console, sign in and run `sudo sed -i '/emulator-menu kiosk: begin/,/emulator-menu kiosk: end/d' /etc/gdm3/custom.conf`.

**A password box at the start anyway?** Usually that is not the sign-in screen but *"unlock your login keyring"*: an
automatic sign-in leaves the desktop's keyring (where it keeps saved passwords) locked, and Chromium, inside the app, used
to open it as it started. The app now never uses the keyring (`--password-store=basic`), so it no longer asks. The kiosk
card also checks the next start for what can still ask:
- a Wi-Fi network whose password is in the keyring (then it cannot connect after an automatic sign-in): **Store it for this
  computer** takes the Wi-Fi password once on the menu's keyboard and keeps it for the whole computer (NetworkManager's
  `psk-flags 0`);
- an encrypted disk: its passphrase is asked before Ubuntu starts, and nothing but turning encryption off can skip that.

Removing your account's password does not help with either; leave it.

**The normal sign-in screen at the start anyway?** Then automatic sign-in is not taking. Besides automatic sign-in, kiosk
mode now also sets GDM's timed sign-in (it signs in 3 seconds after the sign-in screen shows), which catches GDM's
automatic sign-in losing a race at start, a known problem with NVIDIA graphics on Wayland. The kiosk card shows what this
computer says: which sign-in screen really runs (GDM, LightDM or SDDM; the menu now writes that one, and supports SDDM),
whether automatic sign-in and the backup are set, NVIDIA with Wayland, an encrypted home folder (which automatic sign-in
cannot open), and what the sign-in screen logged about it at this start. **Repair automatic sign-in** writes it all again;
**Repair and use Xorg** also sets `WaylandEnable=false`, the usual cure with NVIDIA (the desktop then runs on Xorg too).
An older kiosk mode gets the backup with **Repair** (or leaving and turning on kiosk mode again).

**The menu for the controllers, the desktop for a keyboard.** Kiosk mode starts the menu through a small launcher
(`~/.config/all-in-one-emulator/kiosk-start.sh`, from the autostart entry) that starts it again when it closes by accident;
**Close menu** leaves a note first, and then it stays closed and the desktop shows. The desktop stays usable with a keyboard
and mouse (Alt+Tab away from the menu); **any controller button brings the menu back** to the front (the menu reads the
controllers itself, whatever window has the focus), and it comes back by itself when a game ends, however it ended. A kiosk
mode set up before the launcher existed is switched to it by itself when the menu starts. **Update** in kiosk mode just closes
the app and the launcher starts the new version.

**Sleep and the screen.** Kiosk mode switches off the desktop's own lock screen (also Ubuntu's separate lock when the
computer sleeps), screen blanking and sleep: the desktop's idle timer only sees the keyboard and mouse, so it would put the
computer to sleep in the middle of a game played with a controller. Instead **Settings -> System -> Power -> When idle**
(Off, Screen off, Sleep; after 10, 15, 30 or 60 minutes) counts from the last use of any controller, key or the mouse, and
never acts while a game runs. **Screen off** is woken by any controller (and the keyboard and mouse). **Sleep** saves the
most power; waking needs the power button, or a USB controller or keyboard if the computer allows waking from USB (often a
BIOS setting, "Wake on USB"; "ErP" off). Bluetooth controllers (Joy-Cons, Wii Remotes) can rarely wake a sleeping computer.
After waking there is no password: the lock screen is off.

Because anyone who turns the computer on is signed in, only use it on a computer that is not holding anything private.
Not tested on a real Ubuntu install (the file edits and commands are tested against stand-ins).

## The System tab

The fourth tab of Settings (LB / RB reach it with the others), for Windows and Linux:

Everything in it works with a controller alone, so a kiosk needs no keyboard or mouse at all:

- **Restart**, **Sleep** and **Shut down**: press twice to confirm (`systemctl reboot` / `suspend` / `poweroff` on Ubuntu,
  `shutdown /r` / `/s` and `SetSuspendState` on Windows). Ubuntu allows them without a password only while the signed-in
  person's is the one session (the sign-in screen's own session, or a program holding them back, can count against
  that); the menu then asks for the administrator password on screen and does it as the administrator, instead of the
  system's password dialog, which the full-screen menu could hide (Restart used to do nothing then). Wake a sleeping
  computer with its power button; a USB controller or keyboard may wake it too, Bluetooth controllers usually cannot.
- **The administrator password, with a controller.** Everything that needs it (leaving or turning on kiosk mode, setting
  up Bluetooth, joycond, the Wii Remote permission, Wi-Fi repair, restart when Ubuntu asks) asks for it on screen with the
  menu's own keyboard (D-pad, A types, X deletes, Y shift, B cancels; a real keyboard types too). It is checked with
  `sudo`, kept in memory for 10 minutes and never written anywhere; commands then run through `sudo -S` with it
  (`ui/lib/admin.js`). Newer Ubuntu releases ship sudo-rs, which does not take every option of the classic sudo (that made
  every password look wrong): the menu tries simpler forms and keeps the one that works, and when the password is not
  taken it shows what the computer said (also in the terminal as `[ADMIN]`). **System box** on the keyboard hands over to
  the system's own password box instead (needs a keyboard). Without sudo (or on Windows) the system's own prompt is used.
- **Sound**: the computer's **Volume** (a slider: left and right change it) and **Mute**, and **Sound comes out of**, which
  switches between the outputs (the TV over HDMI, speakers, headphones) and moves what is playing over. Through `pactl`
  (PipeWire or PulseAudio; Ubuntu has it), else `wpctl` (volume and mute only). When the sound goes to the TV over HDMI,
  this is the TV's sound too.
- **TV volume**: the TV's own volume and mute over HDMI-CEC, like its remote. Most PC graphics cards cannot send CEC; it
  works on computers that show a `/dev/cec*` device (some laptops and mini PCs, USB-C/DisplayPort to HDMI adapters with
  CEC; needs `v4l-utils`, which the menu offers to install) or with a USB-CEC adapter (Pulse-Eight, `cec-utils`).
  Otherwise the card says so; use the computer volume.
- **Close menu**: quits the menu (to the desktop). In kiosk mode the menu starts again at the next start.
- **Software update** (a copy run from a git checkout: `npm start`, and kiosk mode, which starts that same checkout with
  Electron): shows the version (the date of the copy) and checks GitHub by itself when the tab opens: *Up to date* or *Update
  available*; **Update** runs `git pull --ff-only`,
  runs `npm install` only when `package.json` or `package-lock.json` changed (npm is looked for on the PATH, next to node and
  under `~/.nvm`), and the app starts again on the new code with the same arguments, so kiosk mode comes back full screen.
  It is refused while a game runs, when the copy has changes of its own in files git tracks (untracked files such as a
  `roms` folder do not count) or commits that are not on GitHub (then run `git pull` yourself), and for the AppImage
  (download the new one). With `npm run server` the menu updates but cannot restart itself: start it again.
- **Software update** (an installed copy: the Windows installer or the Linux AppImage): the menu looks at GitHub Releases
  **every time it starts** (and when this tab opens). A newer version is downloaded in the background when no game is
  running; it is installed only when you press **Update** (refused while a game runs). The menu then starts again on the new
  version; settings and marks are kept. The **portable** Windows program does not update itself: it says "Version X is out"
  and **Open download page** opens the Release. Before an AppImage update the old file is kept as
  `Emulator-Menu.AppImage.previous` next to it; to go back, quit the menu and rename it over `Emulator-Menu.AppImage`.
- **Kiosk mode** (Ubuntu): shows whether it is on, and turns it on or off as above.
- **Wi-Fi** (Linux): for Wi-Fi that stops working after sleep.
  - *Status* shows what the system can see: the kernel version, the Wi-Fi interface and its driver (`ath10k_pci`, ...), the card on
    the PCI bus, rfkill and NetworkManager, the kernel's recent Wi-Fi messages (`failed to wake up device`, firmware errors) and one
    plain sentence: card gone from the bus, driver lost the interface, radio blocked, NetworkManager stopped, or working.
  - **Repair Wi-Fi** asks for the password once, then climbs a ladder and stops at the first step that works: unblock and radio on;
    restart NetworkManager; unload and reload the driver (including `ath10k_core` for ath10k); reset the card on its bus (function
    reset, then remove it from the PCI bus and rescan, which powers it back up and is what works when reloading the driver does not).
    If none works it says so: shut down (not restart), unplug for 30 seconds, start again.
  - **Keep Wi-Fi alive through sleep** installs a small systemd sleep hook
    (`/usr/lib/systemd/system-sleep/emulator-menu-wifi`) that unloads the driver before sleep and runs the repair after waking, plus a
    NetworkManager setting that switches Wi-Fi power saving off. What it does is in the journal (`journalctl -t emulator-menu-wifi`) and
    shows in the Wi-Fi status. Remove it from the same button. Not tested on a real ath10k card (the scripts are tested against stand-ins).
    If it still fails after waking, the kernel messages in the status are what to look at (and the kernel version).

# Install

Download from the project's **Releases** page on GitHub:

- **Windows**: `Emulator-Menu-Setup-<version>.exe` installs for the current user in one click (Start menu and desktop
  shortcuts). The builds are **not code-signed**, so Windows SmartScreen shows "Windows protected your PC" the first
  time: choose **More info**, then **Run anyway**. `Emulator-Menu-Portable-<version>.exe` runs without installing and does
  not update itself.
- **Linux**: `Emulator-Menu-<version>.AppImage`. Run `sudo apt install flatpak libfuse2t64` once, `chmod +x` the file and
  start it. On the first start the setup screen offers **Install**, which copies it to
  `~/Applications/Emulator-Menu.AppImage` and adds a menu entry. Updates replace that one file, so kiosk mode keeps working.

The first start shows a short setup (games folder, controllers, emulators; on Windows a link to the official ViGEmBus page,
which is never bundled). It can be opened again from Settings -> System.

# Releasing (for the owner)

GitHub Actions only **builds and publishes**; it runs no tests. Run `npm test` yourself first.

**The easy way:** **Actions -> New release -> Run workflow** and choose the bump (patch = fixes, minor = features,
major = how the menu works as a whole; *none* releases the version already in `package.json`). It raises the version on
`master`, commits, tags `v<version>` and starts the **Release** workflow (step 3 below). Pull afterwards, since it commits.

**By hand:**

1. Raise `version` in `package.json` (patch = fixes, minor = features, major = how the menu works as a whole) and commit.
2. `git tag v<version>` (for example `v1.4.0`) and `git push origin v<version>`. Nothing is released on a normal push.
3. The **Release** workflow checks that the tag matches `package.json`, makes a draft, builds the Windows installer, the
   Windows portable program and the Linux AppImage (each with the controller daemon), uploads them and publishes the
   Release. Installed copies see it at their next start.
4. A dry run without publishing: **Actions -> Release -> Run workflow** (leave *dry run* on). The files appear as artifacts.
5. A bad release: turn it back into a **draft** on the Releases page (installed apps stop offering it) and tag a fixed patch
   version. Anyone who must go back downloads the older installer or AppImage from the Releases page; old Releases stay.
   Newer data files carry a higher `schemaVersion`; an older version reads them and does not overwrite them.

# Setup (Ubuntu)

Install Flatpak, which the menu uses to install and run the emulators:
```
sudo apt install flatpak
```

## Run from source
```
sudo apt install nodejs npm      # Node 18 or newer
cd ~/all-in-one-emulator
git pull
npm install
npm start                        # windowed
npm start -- --fullscreen        # fullscreen (F11 toggles either way)
```

## Or build a single file to share
```
npm run dist
```
This writes `dist/Emulator Menu-<version>.AppImage`. Send that file to people. They run:
```
sudo apt install flatpak libfuse2t64     # one time
chmod +x "Emulator Menu"*.AppImage
./"Emulator Menu"*.AppImage              # add --fullscreen for fullscreen
```
Nothing else to install: the AppImage already contains the menu and its runtime.

# Using it

1. Click the gear at the bottom right (with a controller: move down to the bottom buttons and press **A** on the gear) to open Settings.
   On a game tile, **X** and **Y** change the game's mark instead (see step 4).
2. Click **Install** next to the emulators you want. They download from Flathub in the background.
   Once installed, **Open** starts the emulator itself so you can map controllers, add BIOS files and
   change settings. Close it to return to the menu.
3. Put your games in the ROMs folder, in a subfolder named after the system:

   | Folder | Emulator | File types |
   |---|---|---|
   | `wii`, `gamecube` | Dolphin | iso, rvz, wbfs, gcm, ciso, gcz, wia, wad |
   | `switch` | Ryujinx (Ryubing) | nsp, xci, nca, nro, nso |

4. Click a game (or press **A**) to play. To set a game's priority, press **X** or **Y** on it (or **F**, or click the top-right badge on its tile; only local games can be marked):
   pressing cycles **Starred** (gold star) → **Backlog** (green square) → **Cleared**. On the home menu, local games are grouped by tier (**Starred** first, then **Backlog**, then everything else), and sorted by **last played** (most recently played first, falling back to title order) within each tier; games only on another computer follow on their own page. Priority and last-played timestamps are saved between runs. Closing the emulator brings you back to the menu.

   **Categories:** the home screen shows one page at a time: **Games** (the default; every system together), **Movies** and **Series**.
   Movies and Series are hidden while empty. **LT / RT** on a controller (or **[** and **]** on
   the keyboard) go to the previous or next category and wrap around; hold to keep stepping. Half a pull is enough.
   inside the category. Press **Up** from the top row of tiles to reach the category name at the top, **A** to open the list and pick one (a mouse click
   on the name does the same; this is also how a Wii Remote, which has no triggers, changes category). The menu remembers the page and game in each category,
   and the last category you used. A new system added to `emulators.json` gets its own category with no code change.

   **Pause menu:** hold **Back + Start** (1.5 seconds by default; Settings -> Sound & controls has a slider from 0 to 2
   seconds in half-second steps, 0 opens it at once). The game is frozen (its processes are stopped, so
   sound and input stand still) and the menu comes to the front with **Quit to menu** (left) and **Reset** (right) as long, thin Wii-style buttons over the game, and at the bottom
   the connected controllers (picture, name, how it is connected, its player lights, and it lights up when you press
   something on it) with **Change controllers** and **Connect controllers** on the right. There is no Resume button:
   **B** closes the menu. Quit and Reset ask for a second **A** press, since they end the game. D-pad moves, A chooses. Holding the buttons again also closes it.
   The combo is found per controller: **Back + Start** on an Xbox-style pad, **− + +** on a Switch controller or Joy-Con pair,
   and **− and +** on a real Wii Remote. Controllers connected while the game runs are watched too.
   Controllers can be connected and changed from the pause menu. A controller that drops out and comes back is picked up by the
   running game by itself. Anything else (a new controller on a player, another mapping) needs the
   game to start again, because Dolphin and Ryujinx only read which controller each player has when a game starts: the pause screen then says so and puts the focus on **Reset**, which ends the game (the save is uploaded as
   usual) and starts it again on the same save. The emulator's settings files are left alone while it runs and written when it closes.
   Dolphin is started with its "confirm on stop" question off, so **Quit to menu** closes it without a second prompt. **Quit to menu** ends the game like closing the emulator, so save first. In the app the pause menu is its own
   transparent window above everything, so the frozen game stays visible behind it; in a plain browser it shows inside the page. The menu reads the controller
   through `/dev/input/js*`; if that isn't readable on your system, the combo does nothing, and you can still
   quit with each emulator's own Stop/Exit (Dolphin's Stop, for example, also returns to the menu).
   If the game cannot be frozen, the screen says it keeps running behind the menu.
   Set `EMU_NO_HOTKEY=1` to turn the combo off. The Wii's own **Home -> Wii Menu** can't be hooked:
   Dolphin runs it as the Wii's real software, so it opens the emulated Wii System Menu, not this one.

**ROMs folder.** From a source checkout this is `roms/` inside the project (same layout as before, so
your existing `roms/wii` and `roms/gamecube` work as they are). The AppImage uses `~/ROMs`. Change it
any time in Settings, or set the `ROMS_DIR` environment variable.

**Importing from other folders.** The import button (box icon) opens the import screen. Under *Watched folders* add
Downloads, a USB stick or any messy folder (a built-in folder browser works with just a controller). The menu scans
them and lists what it found on the *Review* tab: games (Wii, GameCube, Switch), movies, episodes and archives.
**Nothing moves until you press Start** ("Move N files"): **A** includes or skips a row, **Y** changes its category,
**X** sends it to trash, **LB/RB** switch tabs. Games go to `<ROMs folder>/<console>/` with their file name unchanged;
movies go to `<Movies and shows folder>/Movies/<Title> (<Year>)/` and episodes to `.../Series/<Show>/Season NN/`
(Settings -> Games -> *Movies and shows folder*; default `~/Videos/Emulator Menu`, or `media/` in a source checkout).
In Settings -> Games, the ROMs folder and the movies and shows folder each have **Open folder** (opens it in Explorer or
the file manager, to drag files in by hand), **Change folder** (picks another folder and saves it; nothing already in the
old folder is moved; pressed with a controller it opens the menu's own folder browser) and, under them, **Import…**
(this import screen, on its *Watched folders* tab).
Subtitles with the same name move along. Files already in your library (same SHA-256) are shown as "Already in your library".
Every move is journalled, so a crash or power cut never loses a file; originals go to a `.emumenu-trash` folder inside the
watched folder (never deleted), and *Recent imports* can put any move back for 30 days. Files modified in the last minute
are skipped, since they may still be copying.

**Archives.** Drop `.zip`, `.rar` or `.7z` files anywhere in the ROMs folder, then press the import button (the box icon, or **Y**).
They are also processed whenever the menu starts. Games are unzipped into the right system folder
and the archive is deleted (set `KEEP_ZIPS=1` to keep it). A zip placed inside a system folder (for
example `roms/switch/game.zip`) goes into that folder. Wii/GameCube images are told apart automatically;
for other systems, put the zip in the system folder so the menu knows where it belongs. Zips that
are broken or still copying are left alone with a message explaining why. Zip needs nothing installed. RAR uses 7-Zip, unrar, unar or bsdtar when the computer has one (they handle
big archives such as Switch games), and a built-in reader otherwise, which can fail on very large files. `.7z` needs
7-Zip (`p7zip-full` on Linux).

**Controller.** Move with the d-pad or left stick, **A** selects, **LB/RB** change page, **X**
opens Settings, **Y** imports zips, **B** closes Settings. Press **down** from the last row of games to
reach the bottom buttons (refresh, import zips, settings) and **left/right** at the edge of the grid to
reach the page arrows. Inside Settings, the d-pad or stick moves between buttons and **A** presses
the highlighted one. While a game runs, the menu ignores the controller and (in fullscreen) steps out
of the way. The keyboard works too: arrow keys, **Enter** to select, **PageUp/PageDown** for pages,
**S** for Settings, **Esc** to close it.

The mouse works too, as a fallback: once a controller or key is used, a mouse resting over a tile no longer takes the
selection back (the page redraws under it, which the browser counts as entering the tile again); move the mouse and it
chooses again. Clicks always work.

Moving with the d-pad goes where the eye expects, the same way everywhere (Settings, the on-screen keyboards, the Connect
screen): only what lies in the pressed direction counts, something in the same row or column wins over something off to
the side, then the nearest; in Settings the focus stays inside a card while there is more of it in that direction.

Only the controller you are actually using steers the menu (the one whose buttons or sticks moved
last), and a stick that rests off-centre is learned as its centre after a second, so a drifting stick or
a second device can't take over the menu.

**Controllers page.** One page to the left of the first games page (**LB** from the games, or the left
arrow) shows every controller the system can see in player order (Player 1 first), whether it is USB or
Bluetooth, and the mapping it has on the Wii, the GameCube and the Switch. Everything about a controller is
changed here, with the controller itself; the bottom of the screen says what each button does for the
controller on the selected tile:

| Button | Does |
|---|---|
| **A** | Change its player slot: pick Player 1 to 4; whoever was there takes its old place, and each controller keeps the mappings it had |
| **X** | Change its mapping: one list with the Wii, GameCube and Switch mappings made for this kind of controller (or *Automatic*) |
| **Y** | Switch controllers only: combine it with another Switch controller (a left and a right Joy-Con are combined by themselves), or split a pair again |
| **B** | Remove it. **Disconnect** drops its Bluetooth connection but keeps it paired (a button press connects it again, like the Switch's *Disconnect controllers*); **Forget** unpairs it. Either way its player is free for the next controller, and it works while the controller is on (a Joy-Con switches itself off when it is disconnected). A Joy-Con pair joined by joycond disconnects both Joy-Cons (the pair is made by the computer and has no address of its own, so the menu finds the Joy-Cons Bluetooth has connected for it). On a Wii Remote tile that only says *waiting* (a player kept for a remote that is not connected), **B** lets that player go |

The **Connect a controller** and **Mappings** tiles open the two screens that stay separate: pairing, and the mapping
editor. (The older **Players and mappings** table is still there from the pause menu's **Change controllers**.)

If the controller does nothing in the menu, check the Controllers page: it lists what the system can see. If
it is empty, press a button on the controller with the window focused (browsers only expose a controller
after its first button press).

**Settings.** Five sections, switched with the tabs or **LB / RB**: **Games** (ROMs folder, emulators),
**Sound & controls** (menu sound, automatic controller setup, pause hold, theme, launch in full screen), **Mappings** (controller mapping editor),
**Game library** (sharing games between computers, with a **How it works** walkthrough), and **System** (version/build info, power, kiosk mode).

**Artwork.** Each game tile shows a picture when one can be found, and the game's name otherwise:

| System | Where the picture comes from |
|---|---|
| Wii, GameCube | The game ID in the disc header (`.iso`, `.gcm`, `.wbfs`, `.rvz`, `.wia`), then the cover from [GameTDB](https://www.gametdb.com), the same source Dolphin's own cover view uses |
| Anything else | A picture you put next to the game with the same name: `Game.iso` + `Game.png` (`.jpg` and `.webp` work too). This also overrides the automatic picture. |

Downloaded pictures are cached in `~/.config/all-in-one-emulator/artwork`, so each is fetched once and
games work offline afterwards. Compressed `.ciso`/`.gcz` Dolphin images and Switch games have no automatic source; use the
same-name picture for those.

**ROM validation.** Without launching an emulator, the menu checks each local game's file header and structure (and
whether `prod.keys` is present in Ryujinx's `system` folder for encrypted Switch formats `.nsp`, `.xci`, `.nca`). Static
validation runs automatically on app launch/load (after importing any dropped archives), caches results in
`~/.config/all-in-one-emulator/validation-cache.json` during the session by file size, modification time, and key
state, and re-checks when files change or you press Refresh. Games that fail validation stay visible in the grid with a
warning icon showing the reason on hover or in the game's save sheet.

**Sound.** The menu has sound effects (moving, selecting, paging, opening Settings, starting a game,
errors) and background music that pauses while a game runs, while another window is in front, and after five
minutes without input (the next press brings it back). Out of the box it plays small built-in
synthesised sounds and soft music-box phrases. To use your own, put audio files (wav, mp3, ogg, m4a, flac)
in `~/.config/all-in-one-emulator/sounds` (the menu creates the folder with a `README.txt` the first
time it runs):

| File | Plays when |
|---|---|
| `boot`, `move`, `select`, `back`, `page`, `open`, `close`, `launch`, `error`, `toggle` | the menu starts, the selection moves, a button is pressed, you go back, change page, open or close Settings, start a game, hit an error, flip an option |
| `music/` folder | any number of tracks, played in name order on repeat |

A file named after an event replaces just that sound. Reopen Settings after adding files. Turn sound
off or change the effects and music volume in Settings -> Sound. No sound files are bundled: use
recordings you have the right to use. Set `SOUNDS_DIR` to keep the pack somewhere else.

## Movies and shows

Movies and shows sit next to your games as tiles under the **Movies** and **Series** categories (LT / RT changes category).
The menu never ships, hosts or links to any video: it plays files you already have.

Pressing **A** on a tile opens a sheet at the bottom of the screen with big cards, like a game's save sheet (Left / Right
to move, **A** to choose, **B** to close). A movie offers **Continue** (or **Play** when not started) and **Start from the
beginning**. A series offers **Continue**, **Restart the episode**, **Restart the series** and **Pick an episode**
(a series with one season lists its episodes without season headings).

**Folders.** Put files in your media folder (Settings shows where) like this, or let the Import screen do it:

```
Movies/The Matrix (1999)/The.Matrix.1999.1080p.mkv
Series/Some Show/Season 01/Some Show - S01E02.mkv
Series/Some Show/Specials/Some Show - S00E01.mkv
```

**Player controls.**

| Controller | Keyboard | Does |
|---|---|---|
| A | Space / Enter | Play / pause |
| Left / Right | Left / Right | Back / forward 10 seconds |
| LT / RT | PageUp / PageDown (or Shift + arrows) | Back / forward 60 seconds |
| Up / Down | Up / Down | Show / hide the bar |
| Y | `s` | Subtitles (the list ends with **Episodes...** for shows) |
| X | `a` | Audio track |
| Start | Home | Start over (asks once) |
| B | Esc | Save the place and leave |

**Resume.** The place is saved every 5 seconds and when you leave, by the file's content, so renaming or moving it keeps it.
Reopening starts 5 seconds before where you stopped. A movie counts as watched at 92 %, or when under 3 minutes remain
(videos of 20+ minutes). **Start over** restarts from 0 and keeps the watched mark.

**Shows.** A show is one tile with a badge for unwatched episodes. **A** plays the next episode (the half-watched one, else
the next unwatched); **Y** opens the episode list (**X** there marks a season watched). After an episode ends the next
one starts after 10 seconds (**B** cancels). Turn this off in Settings, Movies.

**Posters and episode names (optional).** Create a free account at themoviedb.org, copy your API key (the *v3 key* is the
simplest) and enter it in **Settings, Movies, Enter key**. It is stored only in your own `config.json`, never sent to the
page and never logged. Without a key tiles show the folder name on a plain card. **Fetch posters now** looks each title up
once and keeps the answer on this computer; **Fix matches** lets you pick the right title. This product uses the TMDB API
but is not endorsed or certified by TMDB.

**Formats.** MP4 and WebM with H.264/AAC (and what your graphics card decodes) play directly at their original quality.
MKV and AC-3 / DTS / TrueHD audio are repackaged on the fly, and video this window cannot decode is converted to H.264 at the
same resolution. That needs **ffmpeg** (see the Windows download button in Settings, Movies, or install it with your package
manager on Linux). Nothing is ever scaled down. Picture-based subtitles (PGS) can only be burned in, which is slower. While a
game is running, background work (reading file details, extracting subtitles) pauses.

**ffmpeg.** The menu uses a copy of ffmpeg on your computer; it never bundles one. Linux: install it with your package manager
(`sudo apt install ffmpeg`, or `sudo dnf install ffmpeg` with RPM Fusion on Fedora). Windows: the first-run setup and
**Settings, Movies, Video checks** have a **Download ffmpeg** button that fetches a build from its own site (a GPL build, with
hardware encoders and tone-mapping) into the menu's tools folder, or press **Locate ffmpeg...** to pick one you installed
yourself. The download addresses in `emulators.json` (`tools.ffmpeg`) have not been verified against the live servers. The
Video checks list whether ffmpeg is found, whether a hardware H.264 encoder works, what this window plays directly and whether
HDR can be converted.

## Save slots and cloud saves

Clicking a game opens a sheet from the bottom of the screen: **Which save do you want to play with?**
Each save is a named slot with its own save data, showing when it was last updated and on which computer.
Every game starts with a save called **Default** (made from the emulator's old save if it had one), so you can press A and play. Choose **New save** for another and name it on the on-screen keyboard. On the sheet: **A** plays,
**X** renames, **Y** deletes, **Start** shows older versions, **B** closes. If the emulator already had a save on
this computer from before slots existed, **Use my old save** copies it into a new slot (the original is left alone).

Only the save data belongs to a slot: the emulator's settings are shared by every slot. Settings you change while a game
plays (Ryujinx: full screen, docked or handheld mode, the controllers set up in its Input settings) go back to the
emulator's own folder when the game closes, so they are there for every game afterwards. (On Windows a slot holds a
copy of Ryujinx's `Config.json`, because Windows does not let ordinary programs link single files. Before this fix the
copy was replaced at every start, so those settings were lost.)

**Switch games: smoother play** (Settings → Emulators, on by default). Before each Switch game Ryujinx's `Config.json`
gets: shader cache and PPTC on (built shaders and translated code are kept on disk, so the stutter when something new
appears on screen fades as you play and stays gone next time), PPTC loaded with every core, debug and trace logs
off, and `gclow_latency`, which keeps the .NET garbage collector from pausing the game to collect memory while it plays.
That last one uses more memory, and it is the one setting that turns spare RAM into less stutter. Ryujinx starts in full screen.

Uploading needs git to be signed in to GitHub, even for a public repository (reading never does). The menu tries, in
order: whatever git already has (credential helper, SSH key), a token (`cloudToken` in `config.json`, a `cloud-token.txt` file beside the program, the
`GITHUB_TOKEN` / `GH_TOKEN` variable, or the GitHub CLI after `gh auth login`), then the SSH form of the address.
A save that could not be uploaded stays on this computer and is sent the next time the menu starts or refreshes.

How it syncs (only these three moments, nothing in the background):

| When | What happens |
|---|---|
| The menu starts | Checks the cloud, uploads anything that was waiting, and downloads newer versions of saves already on this computer |
| You click a game | Checks again, shows the slots, and downloads a newer cloud save before the emulator starts |
| The game closes | The slot you played is uploaded (queued for later if you are offline) |

If the same save changed on two computers, a sheet asks: **use the cloud save**, **keep this computer's**, or
**keep both**. The other one is never lost: the local copy is zipped to `~/.config/all-in-one-emulator/saves/backups`
first, and every upload is a new version you can restore from the **Start** history.

**How slots work.** Each slot gets its own data root that links back to the emulator's real folder for settings,
firmware, keys and caches, except the folders holding game saves. The emulator is started pointed at that root
(Ryujinx `-r`, Dolphin `-u`), so slots are isolated without locating or parsing any game's save files. Dolphin slots
cover GameCube memory cards and Wii game saves; Ryujinx slots cover the Switch save folders. Open each emulator
once from Settings before using slots (Ryujinx needs its folders to exist).

**Where saves go.** To the `saves` branch of a separate private repository,
`https://github.com/aidankeighron/all-in-one-emulator-saves` (set `cloudRepoUrl` in `config.json` to use another),
as plain files. History only grows; very old versions can be removed by squashing that branch.

**Setting it up on a computer.** The repository is private, so the menu needs a token to read and write it. Put a
fine-grained GitHub token (this repository only, Contents: Read and write) in a file named `cloud-token.txt` beside
`package.json` (or beside the program). The file is ignored by git, so a zipped copy that includes it works as is.
On your own computer, `gh auth login` or your normal git sign-in works instead. Anyone holding the token can read and
change the saves in that repository and nothing else.

**Privacy.** A save upload contains only the slot's save folders: never games, keys, firmware or emulator
settings. It also holds the save names you type, this computer's name, and timestamps. Commits carry a generic
author, not your identity.

## My devices

Settings -> System -> **My devices** links your own computers (and later a phone) into a private group. Pair two devices
with a QR code or an 8-digit code and confirm the 6-digit match on both screens. Once paired, each device lists the games
and movies the others have; click one to download it. Marks, last played and watch positions follow you. Downloads
resume after a pause or a restart and wait while a game is running. **Away from home:** relays are off by default; add
the other device's [Tailscale](https://tailscale.com) address under Away-from-home settings. Settings also has
**Network checks** that say what to fix.

Paired devices can also hand each other Switch keys and firmware (Settings -> Games -> **Switch keys and firmware**),
always encrypted and only between your own paired devices. Turn on **Ask me before sending keys** to approve each send.
The project never ships keys, firmware or games.

## Game library: share games between your computers

> **Legacy.** Replaced by My devices. It sits under **Legacy sharing (old)** in Settings -> Game library, can no longer be switched on from a fresh install, and will be removed in a later update.

One computer can share its games, and another can browse and download them from inside the menu.

Settings -> **Game library** has a **How does this work?** button that walks through every step. In short:

**On the computer that has the games:** turn on **Share this computer's games**.
It shows an address (like `192.168.1.20:8765`) and an access key. Nothing is shared without the key.

**On the other computer:** enter that address and key under **Get games from another computer**, then **Save**. The menu downloads the host's game list (generated fresh by the host every time, so it is
always current). Games you already have are normal tiles. Games you don't have show a download icon and the size;
click one, press **Download**, and it downloads into the right folder in your ROMs folder. You can keep browsing
while it downloads, cancel it, and start it again later to continue where it stopped. If the host is off, the
last list you saw stays visible.

Only files the menu itself lists as games can be downloaded, never anything else on the host. The connection is
plain HTTP with a key: use it on your home network or over a private network such as [Tailscale](https://tailscale.com)
for different places, and don't forward the port to the internet. If the host has a firewall, allow the port
(`sudo ufw allow from 192.168.0.0/16 to any port 8765`, or `sudo ufw allow in on tailscale0 to any port 8765`).
Games are copyrighted: share only copies you made from games you own, between your own computers.

## Light and dark

Settings -> Sound & controls -> **Light or dark**: *System* (the default) follows the computer's light/dark setting and
changes with it, or choose *Light* or *Dark*. The choice is saved in `config.json` (`theme`).

# Controller setup per emulator

The menu detects the controllers plugged in (Xbox, Switch Pro/Joy-Con, GameCube via the official
adapter, Wii Remote, other gamepads) and, right before a game starts, writes them into that
emulator's settings. Plug a controller in, start a game, and it works. Turn this off with the toggle in
Settings -> Sound & controls.

| Emulator | What is set up |
|---|---|
| Dolphin | GameCube ports 1-4 and Wii Remotes 1-4. A gamepad is the controller of the game's console, using the player's mappings (below): in a Wii game an emulated Wii Remote, in a GameCube game a GameCube controller, never both at once (a Wii game that also takes GameCube controllers, like Smash Bros. Brawl, would otherwise see every gamepad as two players moving together). A connected Wii Remote is set to *Real Wiimote* and keeps its player number; the gamepads fill the GameCube ports from port 1 (a Wii Remote cannot play GameCube games). With an official GameCube adapter, ports without a gamepad use the adapter. |
| Ryujinx | Linux: each player's controller is written into Ryujinx's `Config.json` (`input_config`) by its SDL id. Open Ryujinx once first. Windows: a controller is matched to the entry Ryujinx already has for it (set each controller up once with **Open** in Settings; after that the menu keeps it on the right player). The buttons come from the player's Switch mapping; a layout you made in Ryujinx is left alone until you pick a Switch mapping for that player. The gamepads take Ryujinx's players from Player 1 on (a real Wii Remote has no place in a Switch game). |

Players are numbered in the order the controllers were connected. A controller that drops out and comes back while the
menu runs (a Wii Remote that went to sleep, say) keeps its place instead of moving behind the others.

**Controller names in Dolphin.** Dolphin finds a controller by the name SDL gives it (`SDL/0/Xbox 360 Controller`), which
is often not the name the system shows (`Microsoft X-Box 360 pad`; joycond's `Nintendo Switch Combined Joy-Cons` is
`Nintendo Switch Joy-Con (L/R)` to SDL). The menu works out SDL's name the way SDL does: its mapping database, then its own
names for known vendor and product ids, then the system's name tidied up. The tables are in `ui/lib/sdlnames.json`, taken from
the SDL that Dolphin's Flatpak is built with (`node scripts/sdl-names.js --ref=<SDL commit>` refreshes them; the script
says how to find the commit). On Linux the menu also tells Dolphin's SDL to read Joy-Cons
through the kernel (`SDL_JOYSTICK_HIDAPI_JOY_CONS = 0` in `[SDL_Hints]`), so it sees the same controllers the menu lists,
except when a pair joined in the menu is used (only SDL itself can join those). Existing settings in the files
are kept; only the controller entries are replaced, and the first time a file is changed the original is
copied next to it as `<file>.emulator-menu.bak`. Nothing is written when no suitable controller is
connected, so keyboard setups are left alone.

## Mappings

A mapping says which button on the physical controller does what on the emulated one. Each is made for one **console**
(Wii, GameCube, Switch) and one **kind of controller**: *Xbox / generic* (anything that is not Nintendo's),
*Nintendo* (Switch Pro Controller, Joy-Con, a Joy-Con pair) or *official Wii Remote*. A player with **Automatic**
gets the standard mapping for the kind of controller they have, and the lists on the Controllers page and the editor only
offer mappings made for that kind.

| | Xbox / generic | Nintendo (Switch Pro, Joy-Con) | Official Wii Remote |
|---|---|---|---|
| **GameCube** | GameCube (Xbox / generic) | GameCube (Nintendo): the buttons labelled A, B, X, Y act as A, B, X, Y | none: a Wii Remote only plays Wii |
| **Wii** | Wii Remote + Nunchuk (automatic), or Wii Classic Controller | Wii Remote + Nunchuk + motion (automatic), or Wii Classic Controller (Nintendo) | Official Wii Remote: used as it is, nothing to map |
| **Switch** | Switch (Xbox / generic) | Switch (Nintendo) | none |

A Wii game gets a Wii Remote with a Nunchuk unless you pick a Classic Controller mapping: nearly every Wii game takes
a Remote and Nunchuk, and many take nothing else (LEGO Indiana Jones moves nothing with a Classic Controller). Pick the
Classic ones for games that support it (Virtual Console, Smash Bros. Brawl, Xenoblade).

- **Wii Remote + Nunchuk:** left stick is the Nunchuk stick, the left bumper and trigger are C and Z, the right stick moves
  the pointer, the right bumper shakes the remote and a left stick click shakes the Nunchuk.
- **+ motion (Nintendo):** the same, and the controller's motion sensors are the remote's: swing and tilt it, and point by
  turning it (Dolphin's gyro pointer; click the right stick to centre it). With two Joy-Cons joined into one, the right
  Joy-Con is the remote and the left one is the Nunchuk, each with its own motion. Dolphin reads the sensors of a Pro
  Controller or Joy-Con itself, over Bluetooth.

- **Mappings screen** (the **Mappings** tile): each mapping is a small JSON file in `~/.config/all-in-one-emulator/mappings/`
  (`%APPDATA%` on Windows). Built-ins are read-only: **Duplicate to edit**, or **New mapping** to start from the standard
  one for a console and controller. For your own mappings the **Console** and **Controller** dropdowns choose what it
  is for, and every input's dropdown then lists what that kind of controller has, named the way its own buttons are
  labelled (a Nintendo pad's *A* is the right button; an Xbox pad's *A* is the bottom one), with motion sensors and
  Capture for Nintendo pads only. Wii mappings also choose the extension (Nunchuk, Classic Controller, nothing) and
  whether the remote is held sideways; Switch mappings choose which stick is which and whether motion is on.
- **Players:** the *Players and mappings* table (from the pause menu's **Change controllers**) has the same choices with
  dropdowns: controller, Wii mapping, GameCube mapping, Switch mapping. Choices are remembered by controller
  name, so a pad keeps its player when you unplug it and plug it in again. Changes are written to the emulators
  immediately (**Sync now** repeats it) and again every time a game starts.
- With a gamepad: up/down/left/right move, **A** opens a dropdown, up/down choose in it, **A** picks and **B** cancels; **B** closes the screen.
- The control and input names were checked against Dolphin's source code. Not verified on a real Dolphin or Ryujinx install.
- Not covered: a mapping cannot yet be shared between computers.

## Two Switch controllers as one

Bluetooth shows a pair of Joy-Cons as two controllers. There are two ways to get one, and the menu does both:

**Inside the menu (always on).** The menu puts a left and a right Joy-Con together by itself: they show as one **Joy-Con
pair** card, take one player slot and use one mapping. **Y** on a Switch controller combines it with any other Switch
controller, or splits a pair again (a pair you split stays split).

- **Dolphin** does the joining: the menu writes `SDL_JOYSTICK_HIDAPI_COMBINE_JOY_CONS` into the `[SDL_Hints]` section of
  `Dolphin.ini` and uses the device SDL then reports, `Nintendo Switch Joy-Con (L/R)`. This needs a recent Dolphin
  (one that has the SDL Hints settings); on an older one the two halves stay separate. For motion the right Joy-Con's
  sensors are used. Not tested on real Joy-Cons.
- **Ryujinx** reads one device per player, so a pair is written as its left Joy-Con alone, and the setup message says so.

**Windows needs no helper.** Dolphin and Ryujinx both read Joy-Cons and Pro Controllers over Bluetooth themselves, motion
included, and Ryujinx joins a left and a right Joy-Con into one controller by itself. (The menu used to offer BetterJoy
here. Its virtual Xbox pads put a second program on every Joy-Con, which made the controls lag far behind in games, swapped
A and B in the menu and took the motion away from Dolphin. A copy the menu installed is stopped and deleted the next time
the menu starts; its ViGEmBus driver can be removed from Windows' *Installed apps* if wanted.)

**Linux: one real controller for every program (joycond, set up once from the menu).** **Connect a controller** →
**2 Joy-Cons** → **Set up joycond** walks through it; after that it runs by itself.

| | joycond |
|---|---|
| What it does | Joins a left and a right Joy-Con into one "Nintendo Switch Combined Joy-Cons" controller (press **L** and **R** together; **SL + SR** makes one a sideways controller) |
| Setup steps | 1. checks the kernel is 5.16 or newer 2. installs the `joycond` package (`apt`, `dnf` or `zypper`, password once; on other systems the screen links to the build instructions) 3. connect the Joy-Cons on the Connect screen 4. **Turn on** (`systemctl enable --now joycond`, password once) |
| Afterwards | joycond is a system service that starts at boot. The menu shows the combined controller instead of the two halves it joined |
| Needs | A distribution that has the `joycond` package |

## Rumble

Rumble is on out of the box for gamepads that have it (a wired Xbox controller such as the PowerA 1510523-01 is a standard
XInput pad and needs nothing installed). Dolphin gets both motors of the pad on the GameCube and Wii controllers
(`Rumble/Motor` = `Motor L` | `Motor R`), and Ryujinx's `rumble.enable_rumble` is turned on, on Windows and Linux. Every
mapping has a **Rumble (vibration)** setting (on by default) in the mapping editor to turn it off. A controller without
motors simply does nothing. On Linux the pad needs force-feedback support in the kernel (the `xpad` driver has it). With
joycond, rumble goes through the same way.

## Connecting Wii Remotes and Switch controllers

On the Controllers page (LB from the first page, or click the controller chip at the top right) choose **Connect a
controller**. The screen starts looking at once, like the Switch's controller screen: everyone puts their controller in
pairing mode at the same time and the menu pairs, trusts and connects each one as it turns up (one after another, a few
seconds each), until you press **Done** (or nothing new turns up for three minutes; **Look again** starts over).

Every controller shows as a card: the ones on the computer solid, with their player lights; one being found or connected
greyed out until it is really there (it only counts as connected once the system shows it as a controller, not when
Bluetooth's radio link is up). Pressing **L** on one Joy-Con and **R** on another joins them right on this screen (joycond does
it when it runs). Closing the screen gives every controller that has no player the lowest free player, in the order they
connected, and they keep those players. The four buttons only show how to put each kind in pairing mode:

| Button | How |
|---|---|
| **2 Joy-Cons** | Hold the sync button on each rail until the lights sweep; once both are connected press **L** on the left and **R** on the right together. With joycond on that makes them one controller (players are numbered in the order they do it); without it they are joined the same way on the Controllers page |
| **1 Joy-Con** | Sync button on the rail; with joycond on, then hold it sideways and press **SL + SR** |
| **Pro Controller** | Sync button on the top edge |
| **Wii Remote** | Press **1 + 2** |

A controller paired before needs none of this: a button press connects it again. One that did not connect is shown with ✗
and is tried again when it is put in pairing mode again.

- **Linux:** if Bluetooth is not installed or switched off, the screen offers to install and start it first (one password
  prompt through `pkexec`; `apt`, `dnf`, `pacman` and `zypper` are supported), then starts looking. Switch controllers need
  Linux 5.16 or newer (the menu checks).
  - **Switch controllers that were paired before:** holding the sync button starts a new pairing on the controller's side,
    so the computer's old pairing no longer works and every connection to it is refused (`br-connection-create-socket`,
    common after a Joy-Con was used with a Switch). So a Switch controller the computer already knew is unpaired and paired
    afresh straight away. A refused connection is looked at again a moment later (a Joy-Con sometimes connects itself), up
    to three times, then the controller is paired afresh once. The real reason is in the `[BT]` lines in the terminal. A Wii
    Remote is never unpaired by the menu.
  - **Wii Remotes in a game:** connect them before starting the game. Dolphin looks for them once as the game starts (it
    does not keep searching: searching Bluetooth all the time knocks connected Wii Remotes off on many adapters), and while
    Dolphin plays the menu lets go of them so only Dolphin talks to them.
  - **When a Wii Remote does nothing in a game,** the terminal says why. As a Wii game starts, `[WIIMOTE]` lines list each
    paired Wii Remote (Bluetooth connected, controller part up, whether Dolphin may open it) and which players Dolphin uses a
    real Wii Remote for; the menu also turns on Dolphin's own Wii Remote log, and when the game ends prints its lines as
    `[DOLPHIN]` (from `~/.var/app/org.DolphinEmu.dolphin-emu/data/dolphin-emu/Logs/dolphin.log`).
  - **Connected means really connected:** a controller counts as connected once the system has it as a controller (its HID
    device, found by its Bluetooth address), not when Bluetooth's radio link is up.
  - **Wii Remote:** connected to the computer so it can drive the menu (held upright: D-pad moves, **A** chooses, **B** goes
    back, **1** / **2** are X / Y, **−** / **+** change page, **Home** is Start). The kernel shows its D-pad as arrow keys,
    which the browser's gamepad support leaves out, so the menu reads the remote itself (`ui/lib/wiimote.js`, from
    `/dev/input/event*`). In a game Dolphin uses it as a real Wii Remote. A remote the computer cannot connect is still
    listed: Dolphin connects it itself when a game starts (press 1 + 2 then).
  - **Let Dolphin use Wii Remotes (once):** until this is done a connected Wii Remote's tile on the Controllers page says
    *Not in games yet: X*, and **X** on it does it. Dolphin reaches a remote the computer holds through its raw device
    (`/dev/hidraw*`), which only the administrator may open out of the box. After a Wii Remote connects, the screen offers
    **Let Dolphin use Wii Remotes**: one password prompt, and it writes `/etc/udev/rules.d/72-emulator-menu-wiimote.rules`,
    which gives the person signed in at the computer (and so Dolphin) the raw device of a Wii Remote or Wii Remote Plus, the
    way the system already gives them their gamepads. Delete the file to undo it.
- **Windows:** Windows owns pairing, so the screen opens its Bluetooth page and lists the steps.
- This was tested against a stand-in for `bluetoothctl`, not real Wii Remotes or Switch controllers.

**Settings file.** `config.json` (favorites, players, ROMs folder, ...) is written to a new file that then replaces the old
one, the previous one is kept as `config.json.bak`, and a file that cannot be read is never treated as empty (the menu
uses the last one it could read, or the backup), so one bad moment cannot wipe the favorites. Delete `config.json` to start
over.

**Batteries.** The system's "game controller battery low" warning does not say which controller it means, so the menu
does: each controller's tile shows its battery (*Battery 64%*, *Battery high*, *Battery low*, *Charging*), the chip at the top
right names a controller that is running low, and the menu says so once when it gets low. The pause menu shows it in place
of the connection. The level comes from `/sys/class/power_supply` (Joy-Cons and the Pro Controller only report a level, a Wii
Remote a percentage); a USB pad or one the system does not report on has no battery shown. The system's own notification
cannot be changed from here.

Things to know:
- In a game, a real Wii Remote is used by Dolphin directly; the menu only sets which players use real remotes.
- The official GameCube adapter needs the udev rule from Dolphin's documentation so the Flatpak may use it.
  Adapter controllers play on the port they are plugged into.
- Third-party GameCube adapters in "PC" mode look like ordinary gamepads and are not assigned to GameCube ports.
- The Dolphin control names are written from its documented format and have not been checked against
  every version. If a button is wrong, fix it once in the emulator; the menu
  rewrites the controller entries each launch, so turn automatic setup off if you want to keep manual changes.

To reuse a Dolphin setup from the old Docker version instead (turn automatic setup off first):
```
mkdir -p ~/.var/app/org.DolphinEmu.dolphin-emu/config
cp -r ~/all-in-one-emulator/profiles/profile_1/home/.config/dolphin-emu ~/.var/app/org.DolphinEmu.dolphin-emu/config/
```

## BIOS and firmware

Switch (Ryujinx, which needs `prod.keys` plus a
firmware install) need BIOS, key or firmware files that cannot be redistributed. Each person installs their own: add your keys and firmware under Settings -> Games -> **Switch keys and firmware**, or get them from another of your paired devices (My devices).

## Virtual Controller Slots (Daemon Mode)

Emulator Menu includes an optional native Rust helper daemon (`daemon/`, built to `ui/bin/virtualpad-daemon` via `npm run build:daemon`) that exposes **4 persistent virtual controller slots (Player 1 – Player 4)** to emulators:

- **Persistent virtual gamepads:** Emulators (`Dolphin`, `Ryujinx`) bind statically to `Virtual Pad 1`–`Virtual Pad 4` (`uinput` on Linux, `ViGEmBus` on Windows) so controllers can hot-swap, reconnect, reorder, or split/combine Joy-Cons mid-game without restarting the emulator.
- **DSU / Cemuhook motion server:** Exposes per-slot gyroscope and accelerometer data over UDP on `127.0.0.1:26760` (`--dsu-port`).
- **Home/Guide button interception:** Pressing Home/Guide toggles the pause/quick menu overlay regardless of which emulator has focus.
- **Real Wii Remote passthrough:** Physical Wii Remotes are excluded from the virtual slot layer and continue using Dolphin's native passthrough (`ui/lib/wiimote.js` / `ui/lib/wiimoteaccess.js`).
- **Graceful fallback:** When the daemon binary is not built or cannot start, the app automatically falls back to direct OS detection and dynamic emulator config generation.

# Adding another emulator

Add an entry to `emulators.json`: its Flathub ID, the folders it handles, file extensions and
launch arguments (`{rom}` is replaced with the game's path). The menu picks it up on the next start.
If an install fails, check the Flatpak ID there against [flathub.org](https://flathub.org).

# Testing

[docs/testing.md](docs/testing.md) lists what needs real hardware (multiple controllers, the pause menu, saves,
Bluetooth) and how to try each, plus how to get two computers talking (Windows firewall, Tailscale).

# Credits

The controller pictures are from Kenney's [Input Prompts](https://kenney.nl/assets/input-prompts) pack (CC0, no credit
required), coloured in by the menu (`ui/assets/padart.js`).

# Ideas for later

- [Online mode](docs/online-mode.md): outline only, nothing built.

# Development

```
npm test           # importer and game-list tests
npm run server     # menu server only, then open http://localhost:3000 in any browser
```

Notes:
- The window runs without Chromium's sandbox (`--no-sandbox`), because Ubuntu 24.04 blocks it for
  apps like this and Electron exits with a "SUID sandbox helper" error otherwise. `npm start` and the
  AppImage pass the flag for you; if you run `electron .` yourself, add `--no-sandbox`. The window only
  ever loads the menu server on `127.0.0.1`.
- Xbox 360 (Xenia) has no Linux build, so it isn't included.
- Switch uses the Ryubing fork of Ryujinx from Flathub (a community package; the original Ryujinx and
  Yuzu were discontinued). Other forks such as Eden ship as AppImages rather than Flatpaks, so they
  would need a different install method than this menu has today.
