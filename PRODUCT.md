# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

- **Primary:** the Roon owner who hosts the player, at home, on a computer or phone on the same network as their Roon Core. They want to find something in their library, play it in a room, and adjust it while doing something else.
- **Secondary:** other people in the household, who use the same page without setting anything up.

Other Roon owners installing it themselves are not a target audience.

## Product Purpose

A self-hosted web player for Roon that covers the listen-and-browse loop: find music, choose where it plays, and control it. It is for daily use in place of opening the Roon desktop client.

Success: getting from opening the page to hearing the right album in the right room takes a few seconds and no explanation. This comes ahead of exploring the library.

## Positioning

A stripped-down, album-art-forward take on the Roon client that runs in any browser on the home network, hosted by the listener. It does the everyday part of Roon and leaves setup and audio engineering to the desktop client.

## Operating Context

- Needs a running Roon Core on the network. The server connects to the Core; browsers talk only to the server.
- First use requires pairing: the listener connects to the Core, then enables "Roon Web Interface" in the Roon desktop client under Settings → Extensions.
- Several zones can play at once. Zone state is live and can change from other Roon remotes while the page is open.
- Play, volume and grouping act on real speakers, possibly in another room, as soon as they are pressed.

## Capabilities and Constraints

**Covered**
- Browse albums, artists, composers, genres, playlists, tags and internet radio; search the library.
- Play, pause, skip, seek, shuffle and repeat, per zone.
- Volume and mute per output, including outputs on a dB scale; group and ungroup outputs; move playback to another zone.
- View the queue and play from any point in it.
- Tidal and Qobuz content, once set up in Roon itself.

**Not possible through the public Roon API**
- DSP and EQ, audio device setup, streaming account setup, library import and scanning, backup, and Roon ARC.

**Constraints**
- FastAPI server with one HTML page, plain CSS and plain JavaScript. There is no frontend build step.
- Fonts and other page assets are served locally, so the page does not depend on the internet.
- Browsing follows Roon's session-based browse API. Lists load in pages and can be very long.
- The Core can be slow, missing or dropped mid-session, and the interface has to show this.
- Grouped outputs may reject some commands, such as repeating one track.
- It is for the home network only. There is no sign-in, so anyone who can reach the server can control playback; use from outside would need sign-in first.

**Terminology:** use Roon's own words: Core, zone, output, group, queue, tags, extension.

## Brand Commitments

- The interface calls itself "Roon · web". The name registered with the Core is "Roon Web Interface".
- Voice, as in the current copy: short, plain and specific, saying what happened and what to do next. For example, "Connection lost. Reconnecting…".

## Evidence on Hand

- Real content comes from the listener's own Roon library: cover art, titles, artists and zones.
- There are no testimonials, usage figures or press. Do not invent any.

## Product Principles

Proposed from the purpose above and how the player works today; not individually confirmed by the owner.

1. **Listening comes first.** What is playing, where, and how to change it are always within reach.
2. **Always clear about the room.** Show which zone a control affects before it makes a sound.
3. **Keep the listener's place.** Browsing, going back, refreshing and reconnecting should not lose position.
4. **Be honest about state.** Show loading, refused commands and a lost Core plainly, and never pretend a command worked.
5. **Stay small.** Leave to the Roon desktop client what it already does better.

## Accessibility & Inclusion

- Existing behavior to preserve: keyboard operation of browsing and playback, labelled controls, visible focus, reduced-motion support, and layouts that work down to small phones.
- No formal standard has been set. WCAG 2.2 AA is proposed, not yet confirmed.
