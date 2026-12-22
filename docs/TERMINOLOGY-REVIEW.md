# Advatek terminology

Match these display labels; keep saved action values and API fields unchanged.

| Saved action | Display label |
| --- | --- |
| scene | Play a Scene |
| playlist | Play a Playlist |
| resume | Play |
| pause | Pause |
| restart | Restart current scene |
| previous | Skip to previous scene |
| next | Skip to next scene |
| live | Live Data |
| blank | Blank |
| freeze | Freeze |

Use exact field labels: **Scene Name**, **Playlist Name**, **Number of Times**
and **Fade Time (ms)**. Descriptive prose stays lowercase, such as "enter a scene
name". Preserve **Operator**, **Administrator**, **User Management**,
**Management Interface** and **SHOWTime Dashboard** for named accounts/features.

Play resumes playback. Restart affects the current scene, including a playlist
item; skips require a playlist and resume a pause. Blank is separate from
**Stop Transient Mode**. This package implements neither that function nor
**Toggle Play/Pause**. See [Using the nodes](USAGE.md).

## Advatek resources

Terminology follows Advatek Lighting's
[Management Guide V20260618](https://cdn.sanity.io/files/3y31615s/production/ab47a1fed936138543a63bfa85c4636d89b2e5d7.pdf),
18 June 2026, pages 11, 14, 18, 19 and 23. Protocol semantics follow API v1.9.

- [Current management guides](https://www.advateklighting.com/downloads/management-and-configuration-guides)
- [Product user manuals](https://www.advateklighting.com/downloads/user-manuals)
- [SHOWTime overview](https://www.advateklighting.com/software/showtime)
