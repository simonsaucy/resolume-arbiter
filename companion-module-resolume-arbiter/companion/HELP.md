## Resolume Arbiter

Controls the Resolume Arbiter, the Raspberry Pi that decides whether ProPresenter (OSC) or the lighting desk (Art-Net) can drive Resolume.

### Connection
- **Host**: the Pi's IP. It's shown at the top of the arbiter's Settings page and in the page header.
- **Port**: the arbiter's TCP control port (default 7200).

### Actions
- **Set owner**: ProPresenter, Lighting, Both or Nobody.
- **Lock**: on, off or toggle. While locked, ProPresenter and the desk can't switch control themselves. Companion still can.
- **Wait for desk change**: on, off or toggle.

### Feedbacks
- **Owner is…** lights a button when that source has control.
- **Locked** and **Waiting for desk** light when those are on.

### Variables
`owner`, `locked`, `wait`, `held` (universes waiting for the desk) and `connected`.

When the connection drops, the owner shows OFFLINE and every owner button goes dark, so a stale button never looks live.
