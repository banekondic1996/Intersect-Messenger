<pre>
Version 28:
-Added the menstrual calendar, with the 🩸 button, phase colours, status text and the "Share menstrual state" emoji.
-Removed Google login from the app, the server and the docs.

Version 29:
-Added the "Hidden options" switch, which controls whether the menstrual calendar shows in Settings.
-Added "Fading messages": text goes transparent and photos go black after a while, and a tap reveals them again.
-Fixed the empty gap on the right of the chat list, which my own button style had caused.
-Fixed the name emoji sync. Matrix profile lookups are now logged in, each side updates separately, and failures show a message.

Version 30:
-Long chat titles slide instead of showing "…".
-Fading is now gradual, not instant.
-The name emoji shows 🩸 on period days. Earlier there was none on those days, which probably explained "no emoji".
-Added "Remove background during video call", which uses a random picsum wallpaper and runs on your device. There is also a button in the call.

Version 31:
-Added Status (Auto, Busy, Invisible). Busy declines calls automatically, and Invisible shows you as offline.
-Calls always ring now (no "They are offline" block), and chats show call entries: duration, missed, declined, no answer.
-After 2 wrong passwords, login locks for 10 seconds, on the client and the server.
-Matrix chats got read receipts (double checkmark), a typing indicator and Block user.
-Renamed "Delete chat" to "Clear chat".
-Layout: "Intersect Messenger" is 17px on PC and .item padding is 8px.

Version 32:
-The Status menu item uses coloured circles, and trash and stop icons replace the old ones.
-Matrix chats got Mute notifications.
-The Matrix header shows the other person's online or away status instead of the "password" text.
-The menstrual calendar was reworked to standard cycle timing, so labels and emojis agree.

Version 33:
-Fixed the menu icons so they are centred.
-Calendar taps stay instant. The name update moved off the tap path.

Version 34:
-Matrix users get a "Name" field in Settings like Intersect users have.
-The name emoji updates once, when you close the calendar.

Version 35:
-The Settings section is called "Name" and the field shows the emoji.
-For Matrix, the emoji now goes into your name inside each chat, not your global profile.
-The emoji is rechecked every 30 minutes, so it changes daily.

Version 36:
-A muted Matrix chat shows "Muted" under the name.
-Added a "Blocked users" list with Unblock.
-Added the PIN screen lock. It locks when the app is minimised or started fresh and encrypts the chat password keys with your PIN.

Version 37:
-The PIN pad shows one dot per digit.
-The lock screen is opaque.
-Your login and Matrix token are encrypted while locked, and the page reloads so the chat is gone from the screen.
-"Blocked users" moved under "Sessions".

Version 38:
-The lock encrypts your whole message history and all media with the PIN. Media is decrypted only when opened.
-No blur on the lock screen.
-On a PC (mouse and a wide window), a lock button replaces automatic locking. It sits above the 🩸 button if that is on.

 Version 39:
-You can drag files from your computer onto a chat to send them. A "Drop to send" overlay appears while dragging.
-Matrix users can set a profile picture in Settings by tapping the photo.
-The Matrix settings block now matches the Intersect layout, with "Name" and the photo beside the field.\

Version 40:
-Other people's Matrix profile pictures now appear in the chat list and chat header. Group rooms show their room picture.
-Pictures are cached on your device and encrypted with everything else when the screen lock is on.
-Pictures refresh every 5 minutes.
-Tapping a picture in the chat list opens a larger view.
-Tested on a mock Matrix server only, not on matrix.org.\

Version 41:
-The scrollbar colour is now a visible grey instead of being almost invisible on the light theme.\

Version 42:
-The accent and background colour pickers now apply changes at most once per second while dragging, then once more when you let go.
-Light mode popup buttons use a lighter text shadow.
-With fading messages enabled, hidden photos and videos turn white in light mode and stay black in dark mode.
-Scrollbars were made thicker.

Version 43:
-New "UI scale" option in Settings (85% to 150%).
-The chat scrollbar is back to 8 px and the settings scrollbar is 11 px.
-Only popup-menu buttons get the text shadow. 

Version 44:
-The UI scale setting is now a slider from 50% to 250%, in 5% steps. The percentage updates live while dragging, and the scale applies when you let go.
-Both scrollbar thumbs sit 2 px further left. Their thickness stays the same (8 px in the chat, 11 px in settings).\

Version 45:
-Photos and videos in a chat can no longer be dragged out on PC.
-Links and message bubbles can no longer be dragged either.
-Dragging and dropping files from your computer into a chat works as before.

 Version 46:
-First Android app: the app is now wrapped with Capacitor, with a native layer for notifications, call audio routing, gallery saving and background connection.
-A launch screen offers "Login via Intersect" or "Login via Matrix".
-Intersect login asks for a server address, and the app connects to that server.
-Matrix works without an Intersect server.
-The Worker now sends the CORS headers required by the app.
-Native "New message" notifications (without message text) appear while the app is in the background.
-The call screen has an audio output button for phone, speaker or Bluetooth.
-New setting: "Save photos and videos to gallery".
-Added a GitHub Actions workflow and `ANDROID.md` for building the APK.\

Version 47:
-The Push notifications row is hidden in the Android app.
-Logging in to Intersect from Settings now closes the open settings window.\

Version 48:
-The "Intersect account" row appears only in the Android app, for Matrix-only users.
-No server address is stored until you enter one, and it is kept only after a successful login.
-The build now copies the web files directly into the APK, fixing the "Webpage not available" error.\

Version 49:
-The launcher icon is now the Intersect icon.
-Blank-screen error reports now show what failed.\

Version 50:
-Fixed `C.registerPlugin is not a function`, which prevented the app from starting.\

Version 51:
-Fixed the false "Intersect did not start" message appearing while the PIN screen is up.
-With Screen lock enabled, the app is hidden in the task switcher and covered while in the background.
-An incoming call while the app is in the background now raises a full-screen alert, can appear over the lock screen and can ring.
-Matrix-only users who press the call button are now told to log in to an Intersect server first.\

Version 52:
-Matrix one-to-one chats can now send images directly between devices when Direct transfer is enabled and you're logged in to an Intersect server. If the other person doesn't respond within 7 seconds, the images are sent through the homeserver instead.
-All "Log in" labels now say "Login".
-Matrix login now has a "Login SSO" button next to "Login".
-New Settings switch: "Receive messages and calls in the background".
-Pressing Back from a chat reopened after minimizing now leaves the app.
-Account list:
  -Hold your profile picture to open it, or use the profile icon next to the keyboard button on the login screens.
  -Selecting an account asks for the password again.
  -Hold an account to remove it from the list.
  -"Add new account" is now at the bottom.
-Fixed an issue where logging in as a different user showed the previous user's chats. The app now wipes the previous user's local data first.\

Version 53:
-The app now handles the Android Back button itself. It closes a window first, then a chat, and finally minimizes the app.
-Matrix invitations:
  -The password field is now clearly marked as optional.
  -The actual error is shown if joining fails.
  -Problems occurring after a successful join no longer show as "Could not join".
  -The join request now names the inviter's server.
-The background connection now uses a hidden notification channel, so "Connected" should never appear. The "Hide notification" button has been removed.
  
</pre>
