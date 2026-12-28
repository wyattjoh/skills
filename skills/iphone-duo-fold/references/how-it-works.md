# How folding works

The mechanism is private and undocumented, so an Xcode update can break it. It was measured on Xcode 27.2 (27B52) with the `iOS-27-2-iPhone19-4` runtime.

## Mechanism

`scripts/duo-helper.m` is compiled on first use into `${XDG_CACHE_HOME:-~/.cache}/iphone-duo-fold/`, named by its source hash, and run inside the simulator with `simctl spawn`.

- **Fold:** it posts the HID event that Device Hub's slider sends: vendor-defined, usage page `0xFF61`, usage `0x5B`. The data is a binary IOCF-serialized dictionary: `{provider: "com.apple.Virtualization.VirtualMachines", source: "hinge-slider-control", type: "range", value: <degrees>}`. locationd turns it into the hinge angle and SpringBoard picks the display.
- **Rotate:** the same event with `source: "orientation-picker-control"`, `type: "enum"` and a value of `portrait`, `pud`, `landscape-left` or `landscape-right`.
- **Read back:** the angle comes from CoreMotion's private `CMAngleManager`; the display, rotation and orientation come from `devicectl device info displays`. `simctl io enumerate` reports both panels on in every pose, so it cannot tell the state.

## Measured behaviour

- The display swaps 1 to 3 s after the angle changes.
- The display depends on the path, not only the angle. One move from closed shows the inner display at 90 degrees and above and the cover at 80 and below. One move from open keeps the inner display at 90 and above and shows the cover at 80 and below. A series of small steps can keep the old display: 0, 30, 60, 90, 120 stayed on the cover until 150, and 130 down to 30 in steps stayed on the inner one.
- An angle sent while SpringBoard is still starting is recorded without swapping the display.
- In both cases sending the same angle again does nothing, while sending 0 and then the angle works. `duo.ts` does that when the expected display has not appeared after 6 s.
- Orientation values are a quarter turn off on the inner panel: `portrait` gives a landscape interface, and `devicectl` reports orientation relative to the panel in use. `duo.ts` maps the names.

## When it breaks

Run `duo.ts <udid> state` first. If reading works but folding does not, the event payload probably changed. If `state` fails in the helper, `CMAngleManager` changed.

The supported route is `XCUIHinge` (`XCUIDevice.shared.hinge?.angle`, in radians; `hinge` is nil on devices without one), which the Xcode 27.3 release notes announce for XCUIAutomation. It is absent from Xcode 27.2 and works only inside a UI test, so prefer it for UI tests once the project builds with 27.3.

## Sources

The helper was written from the method these describe:

- [Scripting the iPhone Duo simulator](https://skarol.dev/posts/scripting-the-iphone-duo-simulator/) and [duoctl](https://github.com/skarol/duoctl) (MIT): payload, orientation event, inner panel quarter turn
- [hinge](https://github.com/artemnovichkov/hinge) (MIT): event and `CMAngleManager` read back
- [auto-mobile issue 8254](https://github.com/kaeawc/auto-mobile/issues/8254): the Device Hub, locationd and SpringBoard chain
- [Xcode 27.3 release notes](https://developer.apple.com/documentation/xcode-release-notes/xcode-27_3-release-notes) and [XCUIHinge](https://developer.apple.com/documentation/xcuiautomation/xcuihinge/angle)
