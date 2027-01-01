# Couchsync

Watch videos in sync with friends. One small Node server, one dependency (`ws`), no build step, no accounts, no ads.

## Run it

    npm install
    npm start          # http://localhost:3000

Or with Docker:

    docker build -t couchsync .
    docker run -p 3000:3000 -v couchsync-data:/app/data couchsync

Put it behind HTTPS before inviting people (any reverse proxy that forwards WebSockets on `/ws`). Voice, camera, screen share and Twitch embeds only work on an https address or on localhost.

On Azure App Service: turn on Web Sockets, and set `DATA_DIR=/home/data` so rooms survive restarts.

## What it does

- Rooms with a shareable link. Rooms are saved to disk and removed after 30 unused days.
- Synced play, pause, seek and speed for YouTube, Vimeo, Twitch (videos and live channels), SoundCloud, and direct video/audio links (mp4, webm, mp3, HLS .m3u8).
- Shared queue: add, reorder (drag or arrows), remove, autoplay next, loop.
- Chat, with links you can add to the queue in one click.
- Real full screen: the whole stage goes full screen with synced controls and optional chat floating over the video. Keys: Space/K play, F full screen, M mute, arrows seek, Enter to chat in full screen.
- Voice, camera and screen share (peer to peer, up to 8 people).
- Owner and moderator roles: limit who controls playback or edits the queue, remove people.
- "Click video" lets clicks reach the embedded player itself (skip an ad, pick quality).

## Settings (environment variables)

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | Port to listen on |
| `DATA_DIR` | `./data` | Where `rooms.json` is kept |
| `ROOM_TTL_DAYS` | `30` | Days before an unused room is removed |
| `YOUTUBE_API_KEY` | none | Turns the link box into a YouTube search box too |
| `ICE_SERVERS` | Google STUN | JSON array of STUN/TURN servers for calls. Add a TURN server if people behind strict firewalls can't connect |

## Notes

- Room ownership is tied to the browser that created the room (a random key in local storage). There are no passwords.
- Sites that need a login (Netflix and similar) can't be embedded by any web page, so they aren't supported. There is no browser extension.
- `npm test` runs a protocol test against a throwaway server.

## Deploy on Render

Push this folder to a GitHub repo, then in Render choose New > Blueprint and pick the repo; `render.yaml` sets everything up on the free plan. The free plan sleeps after 15 idle minutes and wipes saved rooms when it does, so `AUTO_CREATE_ROOMS=1` is set: an old room link opens a fresh, empty room instead of an error.
