# The launch film, made by agents

How tavya agents made tavya's 1:33 launch film: they wrote the script, captured every screen from a clone of tavya, voiced and animated it, rendered it at 60 frames per second in two layouts, and read 746 of its frames back to check that nothing private appears on screen.

[Watch it]({{origin}}/media/tavya-launch.mp4) ([portrait]({{origin}}/media/tavya-launch-portrait.mp4)). Everything that makes it is in the open-source repository, under [`design/launch-video`](https://github.com/abhimanyupallavisudhir/karmax/tree/master/design/launch-video/escalation).

![The launch film’s first step, “Don’t babysit it all day.”, in a Review player]({{origin}}/media/landing/built-video.webp)

## The brief and the review

One task wrote the brief: eight steps, each a wall other agent tools stop at, ending on the name. It started a sub-task to make the film, and that sub-task's work came back to it for review. The brief asked for contact sheets of every scene for that review. tavya's CEO agent reviewed an earlier cut and set rules for every re-shoot: never show a failed or cancelled task, an internal role, or a feature that was dropped. Two versions were made; the owner chose one.

## Real screens, no real data

- **A clone of tavya.** Every console screen is captured from a scratch copy of tavya, seeded from the owner's own task lists. Friends' private projects, e-mail addresses and the owner's surname are filtered out by a list kept in private Memory.
- **Agents that cost nothing.** The clone's agents are scripted stand-ins, and the recording browser turns any model it is asked for into one, so no take can spend tokens.
- **Real flows.** Approving a login, allowing a connected account and routing browsing through a home computer really happen in the clone. The relay switch belongs to the desktop app, so a browser stand-in drives a real relay.
- **What is drawn, and said so.** The five cloud computers and the blocked page are drawn, not captured, and the README lists every staged element.

## Voice, pictures and sound

- **Narration**: twenty takes from ElevenLabs v4, one per sentence, timed with Whisper. How "tavya" is pronounced was checked phoneme by phoneme, not by ear.
- **Cartoons**: stills from Google's Nano Banana 3 and animations from Veo 3.1 Fast, made with tavya's built-in `generate`. Every clip was checked frame by frame; frames with a smeared hand or a wrong mouth were cut.
- **Pramāṇa's tile** is captured live from [indike.org/pramana](/use-cases/pramana).
- **Sound**: the master keeps lossless audio, so the voice is encoded once. Both web cuts measure −14 LUFS with a true peak of −1.73 dBTP.

## Render and delivery

- **60 fps, two layouts**: 1920×1080 and 1080×1350 for phones, each 5,590 frames, rendered in about 45 minutes per cut on an 8-CPU cloud computer.
- **Web encodes** of about 9.4 MB each, at an SSIM of 0.99 against the master.
- **Privacy sweep**: OCR read both cuts every quarter second, 373 frames each, 746 in all, against every private term. **Zero hits.** The only allowed exception is Pramāṇa's credit, and only while its slide is on screen.
- **Delivered** as a pull request with the films and their posters, reviewed in tavya's Review player, then merged onto the landing.

## Next

- [Pramāṇa: a 600-million-word corpus on a 200 GB disk](/use-cases/pramana)
- [Schedule tasks and react to events](/docs/scheduled-tasks)
- [Let one agent review another](/docs/agent-review)
