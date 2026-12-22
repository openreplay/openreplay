## 11.0.27

- canvases are streamed only while an agent is connected: every canvas was captured at 30 fps from the start, and each agent visit or tracker restart added another capture that never stopped
- a canvas with cross-origin content no longer keeps the whole recording from starting
- pages with Assist can use the browser's back-forward cache (needs tracker 20.0.2+); Assist reconnects when the page is restored

## 11.0.26

- remote control: typing into a masked input or textarea no longer overwrites it with stars. The agent's copy of a masked field shows stars (or nothing for hidden fields and passwords), and that text replaced the real value; the agent's edit is now applied to the real value instead, at the same place. In a hidden field, what the agent types replaces the value
- remote control into inputs inside shadow DOM (Lit and other web components) also needs the agent-side fix in the OpenReplay dashboard (player), which now focuses the input inside the component instead of its host

## 11.0.25

- `singleStream` option: while an agent watches the session, the recording is sent to the agent only and not to the backend, so the page uploads one stream instead of two. The saved replay has a gap for that time (events, errors and network requests from it are not saved either) and continues from a full snapshot once the last agent leaves or the assist connection drops, also in a background tab. With `requestConfirm`, the pause starts after the user approves. Needs tracker 20.0.1+; off by default

## 11.0.24

- call and remote control state handling updates; every agent in the call is shown in the call window
- `stop()` ends remote control, so a later `start()` asks again
- canvas streaming follows masking changes
- remote control can type into `<textarea>` (was throwing `TypeError: Illegal invocation`)

## 11.0.23

- remote control works inside shadow DOM: clicks go to the element under the cursor inside open shadow roots (Ionic datetime, Stencil and Lit components) as composed events, and scrolling finds the scroll container through shadow roots and slots (`ion-content`)

## 11.0.22

- canvases masked by `privateMode`, `data-openreplay-obscured` or `domSanitizer` are no longer streamed to agents, and a canvas masked later stops streaming; `canvas.disableCanvas` turns canvas streaming off
- the page title sent to agents goes through `privateMode` / `urls.titleSanitizer` (tracker 20.0+)
- a call resumes without the confirmation prompt only when the same agent redials it shortly after a page reload; stopping assist ends the active call and releases the microphone

## 11.0.20

- fixes towards stability of connection on restarts, page visits etc
- `requestConfirm`: session data updates (userID, metadata, page title, tab
  activity) are no longer suppressed while waiting for the user's approval;
  only replay messages, calls, remote control and canvas streams are held back

## 11.0.19

- add an option to require user permission to view assist session
- `requestConfirm` option: require user confirmation before anything is sent to agents; popup shown when first agent connects, approval remembered per-tab until `stop()`
- `sessionConfirm` option to customize the confirmation popup text/style
- `onSessionConfirmApprove`/`onSessionConfirmDeny` callbacks

## 11.0.18

- autostart options
- start/stop methods
- options to ignore anonymous sessions

## 11.0.17

- improvements for rc interaction with select els

## 11.0.16

fixes for possible memory leaks and remote control safety

## 11.0.13

- prevent disconnects on page reload

## 11.0.12

- fixes for answer icon

## 11.0.11

- security improvements and small refactoring changes

## 11.0.10 & .9

- small fixes related to cobrowsing and tab communication

## 11.0.8

- adapt to new tracker

# 11.0.7

- improve support for multitab browsing during remotecontrol/calls

## 11.0.6

- fix for canvas assist

## 11.0.5

- fix ice candidates usage

## 11.0.4

- pass stun/turn credentials (if present) from ui

## 11.0.3

- fix for remote-control clicks on svg elements (+ bubbling)

## 11.0.2

- add sessionId header on socket.connect for sticky sessions

## 11.0.1

- fixed rare issue causing videocam feed to be black during calls
- new call widget url to prepare for multi-user calls

## 11.0.0

- migrate to native webrtc, remove peerjs

## 10.0.0

- memory handling improvements to prevent possible leaks on sessions with multiple canvas nodes
- use new tracker.waitStatus api to wait for restarts

## 9.0.0

- support for message compression inside plugin (requires v1.18 frontend)
- support for assist-only mode (requires EE license)
- open peer connection dynamically on call

## 8.0.4

- fix for multiple canvas streaming

## 8.0.3

- make assist canvas layer hidden from canvas capturer

## 8.0.2

- another fix for peer reconnection strategy

## 8.0.1

- fix peer reconnection strategy

## 8.0.0

- Keeping up with major tracker release.

## 7.0.3

- small fix for canvas context tracking

## 7.0.1

- mark live sessions with ux test active

## 7.0.0

- `socketHost` to support electron
- canvas support

## 6.0.3

- expose assist version to window as `__OR_ASSIST_VERSION`

## 6.0.2

- fix cursor position for remote control

## 6.0.1

- few small fixes for reconnects

## 6.0.0

- added support for multi tab assist session

## 5.0.2

- Added `onCallDeny`, `onRemoteControlDeny` and `onRecordingDeny` callbacks to signal denial of user's consent to call/control/recording

## 5.0.1

- dependency updates

## 5.0.0

- fix recording state import

## 4.1.5

- fixed peerjs hack that caused ts compile issues
- - added screen recording feature (EE) license

## 4.1.4

- added peerjs hack `Peer = Peer.default || Peer` to prevent webpack 5 import error

## 4.1.3

- fixed issue with agents reconnecting on new page (setting array without agentinfo)

## 4.1.2

- added agentInfo object to most assist actions callbacks
- added relative path (with port support) for assist connection
- ensure releaseControl is called when session is stopped
- fixed videofeed window sizes
- fixed "black squares" in videofeed when one of the users turn off camera
- fixed html chat snippet layout

## 4.1.x-4.1.1

- mice name tags
- smaller font for cursor
- remote control status for end user
