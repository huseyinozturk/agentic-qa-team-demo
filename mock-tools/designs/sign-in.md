# Design: Sign in
Screen id: sign-in
Owner: Design (a fake role). Fourth in the source hierarchy, after PRD, API spec and design notes.

## Elements
- `email-input`: the e-mail field
- `send-code-button`: requests a one-time code for the entered e-mail
- `code-input`: the 6-digit code field
- `verify-code-button`: checks the code and signs in
- `signin-error-text`: the error line under the form
- `signed-in-email-text`: the signed-in e-mail in the header, on every screen

## Behaviour
D1 The sign-in screen shows the e-mail field, the code field and the two buttons.
D2 A wrong or expired code shows "Invalid code" in `signin-error-text` and keeps the user on the sign-in screen.
D3 A correct code signs the user in and the header shows the e-mail in `signed-in-email-text`.
D4 Example data for tests: the test environment sends no e-mail. A code counts as delivered when it is requested, and a test mailbox keeps it for the tests. Each request gets a different code, and 000000 is never one.
