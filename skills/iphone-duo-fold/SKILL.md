---
name: iphone-duo-fold
description: Folds and unfolds a booted iPhone Duo simulator from the shell, and reads its hinge angle, display in use and orientation. Use when a task needs the iPhone Duo opened, closed, half folded, set to a hinge angle or rotated, or a screenshot of its cover or inner display.
compatibility: macOS on Apple silicon with Bun and Xcode 27.2, including an iPhone Duo simulator runtime
---

# iPhone Duo fold state

Goal: the named iPhone Duo simulator is in the pose the task needs, confirmed by the state the command prints. It needs no Device Hub window, no focus change and no permission prompt.

```bash
bun $SKILL_DIR/scripts/duo.ts <udid|name> <command>
```

| Command         | Result                                                                                             |
| --------------- | -------------------------------------------------------------------------------------------------- |
| `open`          | 180 degrees, inner display (usually landscape)                                                     |
| `half`          | 130 degrees (Device Hub's "Partially Open"), inner display                                         |
| `close`         | 0 degrees, cover display                                                                           |
| `angle <0-180>` | That angle: inner display from 90 up, cover below                                                  |
| `orient <way>`  | `portrait`, `landscape`, `landscape-left`, `landscape-right` or `upside-down`, as the screen reads |
| `shot <file>`   | PNG of the display in use                                                                          |
| `state`         | Reads without changing anything                                                                    |

Each command waits for the result (usually 3 to 5 s, about 12 s when it has to pass through closed) and prints one JSON line: `angle`, `display` (`LCD` is the cover, `LCD-1` the inner display), `interface`, `device`, `rotation`, `backlight`. Exit 1 means the pose was not reached, and stderr carries the last state.

## Working with it

- Fold only a simulator this task owns. Another session may be using a booted Duo, so create one when unsure: `xcrun simctl create <name> "iPhone Duo"`, then boot it. Delete it when done.
- `orient` works only as far as the app in front allows, so launch the app under test first. On the closed cover Safari takes both landscape ways, while Settings and the home screen stay portrait and the command exits 1. No app tested took `upside-down` there.
- Use `shot` for screenshots: plain `simctl io screenshot` captures the inner display, which is black while closed.
- A fold changes the screen size and every element position, so read the UI again before tapping.
- `angle` may pass through closed to make the display swap, so an app under test can see an extra close and open.

Read [how it works](references/how-it-works.md) when a command fails after an Xcode update, when changing the scripts, or when choosing between this and Apple's `XCUIHinge` API.
