# Lessons from the first simulator run (read before any UI or flow work)

The mobile app passed every gate in phases 3C and 3D and still failed 11 of 11 flows on a real iOS simulator. Every item below was found only by running it. Apply them from now on, to mobile, web and any new surface.

## 1. "Runs in Node" is not "runs in the app"
- The app runs on Hermes (React Native), not Node. Do not use APIs Hermes lacks. Known case: `URLSearchParams.size` is undefined there, so `params.size > 0` was always false and **every filter was silently dropped**. Use `params.toString() !== ''`, `Array.from(...)`, plain loops.
- Code shared between web and mobile (`api.ts`, `format.ts`, `flags.ts`) must stick to the common subset of both runtimes. When you fix one copy, fix the other and keep them byte-identical.
- A gate that only runs in Node cannot prove the app works. Say so in the report, and never write "works" for something you did not run on a device.

## 2. Layout rules for mobile screens
- Wrap the root in `SafeAreaView`. Otherwise the header sits under the status bar and Dynamic Island, and taps on it go to the system.
- Screen content must scroll: wrap it in a `ScrollView` with `keyboardShouldPersistTaps="handled"`. Otherwise long lists are cut off and the first tap only closes the keyboard.
- Put controls a flow must reach (pager, primary buttons) where they are visible without scrolling, or make sure the flow scrolls safely.
- Text inputs used by tests set `autoCorrect={false}`, `autoCapitalize="none"`, `spellCheck={false}`. The iOS keyboard changed "lamp" to "lampy".

## 3. Test ids and accessibility on iOS
- `TouchableOpacity` is an accessible element: it **swallows** the ids and text of its children. A `testID` on a nested `Text` inside a touchable is invisible to Maestro. Give each element a separate, non-nested place (a `View` row with sibling `Text`s) and set `accessible={false}` on the touchable when children must be found on their own.
- Nested `Text` inside `Text` is merged into one element on iOS. Never nest a Text that needs its own `testID`.
- After adding a `testID`, check it in a real run, not only with the testid lint.

## 4. Maestro facts (version 2.6)
- `text:` matches **case-insensitively** as a regex. To assert exact case use `(?-i)`, for example `text: "(?-i)${EMAIL}"`. Without it a "shown in upper case" bug can never be caught.
- There is no `textRegex`. Use `text:` (it is already a regex).
- `hideKeyboard` on iOS taps the screen and can open whatever is under the finger. Close the keyboard with `pressKey: Enter`.
- A `swipe` or `scrollUntilVisible` over tappable cards can start a tap. Prefer layouts that need no scrolling for the target.
- The runner's error line is the first line that matches "fail|error|assert", which is often a step that COMPLETED. To see the real failure run `maestro test` on the one flow and read the lines after `FAILED`, then open the screenshot in `~/.maestro/tests/<latest>/`.

## 5. Native build facts
- `expo prebuild` creates `mobile/ios` (git-ignored; never commit it). The Expo CLI could not find the Simulator app, so build with `xcodebuild -workspace ... -scheme TokenMart -destination 'id=<udid>' -derivedDataPath <dir> build`, then `xcrun simctl install booted <app>`.
- CocoaPods needs `LANG=en_US.UTF-8` (Homebrew Ruby 4 crashes on ASCII-8BIT otherwise).
- A debug build needs Metro running (`npx expo start`).

## 6. Flags and scenarios
- The backend reads the scenario at start-up. `scenario apply` and `scenario reset` now also call `POST /admin/reset` on a running backend (data and flags go back to the scenario defaults), so no restart is needed. A native app reads the flags once at launch: relaunch it (`launchApp` with `clearState` does).
- A seeded bug must be verified in a live run with the flag ON (the flow fails) and OFF (the flow passes). A flow that passes with the bug on does not catch the bug.

## 7. Leave nothing behind
- A test that creates a folder in the temp directory removes it, on success, on failure and on early return. The gates had left 4,000+ folders (300 MB) before they were fixed.
- Close every server and listener you open; an open listener keeps a Node process alive forever (a two-line probe ran for 38 minutes).
- Never run two sweeps at once, and never leave scratch tests in /tmp.
- End every piece of work with `./scripts/hygiene.sh`.

## 8. Process
- Every phase that touches UI ends with a "device check" task for the owner or supervisor: boot a simulator, run the flows live, look at one screenshot per screen. List what was not run.
- When a gate and the phase text disagree, stop and write it in `docs/mock-project-questions.md` (the chain did this correctly in 3D). Never loosen a gate.
- Never commit generated native projects, build output, or `node_modules`.

## 9. Commits (decided by the owner, 2026-11-23)
- The builder (GLM) may commit its own phase work, but **only after** the handoff channel has a `CLAUDE COMMIT-OK` line from the supervisor. That line comes after `CLAUDE SWEEP-DONE` and `CLAUDE ACCEPTED` and names the exact files to add and the commit message. Until then do not commit anything.
- Add exactly those files with one `git add <explicit paths>` and make one `git commit -m "<that message>"`. Never `git add -A`, `git add .` or `git commit -a`. Never add anything under `gates/`, `.claude/` or `.mock-state/`, and never a file that is not on the list. Files in the working tree that are not on the list are left alone; ask with `GLM QUESTION`.
- After committing write `GLM COMMITTED <short hash>` on the handoff and stop.
- Never push, amend, rebase or change git config. The owner pushes, and only after real-agent testing.
- `CLAUDE FINDINGS` instead of `COMMIT-OK` means: fix the findings, write `GLM READY-FOR-SWEEP` again and wait again.
- Phase prompts and gates (`docs/mock-project-phases/*`, `gates/*`) are committed by the owner, not by the builder.
