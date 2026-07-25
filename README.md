# Audio Clipper

Cut a recording into clips by pasting a list of timestamps. Runs entirely in the
browser — open the link, pick a file, get the clips.

**The audio never leaves the device.** There is no server, no upload, and no
build step. Just static files.

## How the cutting works

Both supported formats are cut *losslessly*, by copying the original bytes
rather than re-encoding:

| Format | How | Accuracy |
|---|---|---|
| **WAV** | The `data` chunk is raw PCM, so a cut is a byte offset computed from the sample index. A new header is written and the samples are copied verbatim. | **Sample-accurate** — output is bit-identical to the source range |
| **MP3** | An MP3 is a sequence of self-contained frames, so a cut is a byte slice on a frame boundary. | ~26ms (one frame) |

Nothing is decoded or re-encoded, so there is no generation loss and cutting a
one-hour recording takes milliseconds.

Anything else (M4A, voice memos, FLAC) is rejected with a clear message rather
than silently mangled — those need real container muxing, which would mean
shipping a ~30MB WASM build of ffmpeg.

### Why it works on a phone with a 500MB file

Every clip is a `Blob` built from `File.slice()`, which is a *reference*, not a
copy. The browser reads bytes only when a download actually runs. Memory stays
flat regardless of how big the recording is — the header parse reads a few KB,
and that's it.

The one place bytes must actually be read is the CRC32 when building a `.zip`.
That is done in 4MB chunks with progress reported, and nothing is retained.

Measured, not assumed: opening a 400MB / 3h38m recording, parsing it, and
cutting three multi-megabyte clips held the JS heap at **1MB** start to finish.

## Timestamp formats

One range per line. All of these work:

```
00:01:20 - 00:02:45              h:mm:ss
1:20 - 2:45                      m:ss
00:01:20.500 --> 00:02:45.250    WebVTT arrow
00:01:20,500 - 00:02:45,250      SRT comma decimals
83.5 165.2                       plain seconds
0:45 - 1:30   Cold open          trailing label names the clip
```

Separators `-`, `–`, `—`, `to`, `→`, `-->` and tabs are all accepted. Lines
starting with `#` are comments. You can paste a whole `.srt` file and it will
pick out the cues and ignore the subtitle text.

Ranges are validated against the real length of the recording *before* anything
runs, so a typo shows up as a red row rather than a silently empty file.

If you'd rather find the marks by ear, the player has **Mark start** / **Mark
end** buttons that append a correctly formatted line for you.

## Development

```bash
npm test
```

31 tests. The WAV and MP3 cutting is verified against ffmpeg as an independent
reference — byte-for-byte comparison of extracted PCM, plus decoded-sample
duration checks. The zip is verified with the system `unzip -t`.

To check a real recording without running the app:

```bash
node tools/inspect.js /path/to/recording.wav
```

It reads only the header region, prints the RIFF chunk layout and the parsed
format, and does a test cut. Useful when a recorder writes unusual metadata
chunks.

To serve locally:

```bash
npm run serve
```

## Notes

- A cut VBR MP3 has no Xing header, so some players will *display* a slightly
  wrong duration. The audio itself is correct — verified by decoding.
- Clips exist only while the page is open. Save them before navigating away;
  the page will warn you.
