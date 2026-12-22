# Changelog

Notable changes to this project. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.2.0]

### Added

- Delete a recording's audio or video file and keep its transcript, highlights, notes and insights (`deleteMediaFile`; "Delete the file, keep the transcript" on the recording's page). Share links then show the quotes with nothing to play, and a restore from an older backup deletes the file again. Recordings say whether they still have a file (`hasFile`).
- Erasing a participant lists the recordings, notes and insights that stay but still mention them by name, part of their name or email (`stillMentioned`), on the confirmation page and in the API's answer, so the owner can edit them.
- Word documents (`.docx`) become transcripts when uploaded, so their text can be highlighted, cited and searched like plain text. Deleted tracked changes, field codes and repeated text-box copies are left out; a damaged document is refused.

## [0.1.0]

### Added

- Projects with studies and participants, and members with owner, editor and viewer roles.
- Uploads of audio, video, PDF, Word, plain text, WebVTT and SubRip, streamed to disk or an S3-compatible bucket within a size limit. Caption and text files become transcripts at once.
- Transcription through a local whisper.cpp binary or an OpenAI-compatible endpoint, with ffmpeg for video and other formats, run from a job queue that survives restarts.
- Transcripts with speakers and timestamps that can be corrected; highlights keep their words and seconds through corrections.
- Highlights from a text selection or typed words, tags and tag groups, and notes.
- Insights that must cite at least one highlight, each quote linking to the second it was said.
- A player for members that starts at the quoted second, through short-lived links signed for one person.
- Full-text search across every project you belong to, filtered by project, kind, tag, participant and date.
- Optional AI help with your own OpenAI-compatible model: suggested tags and drafted insights that wait for a person, and short summaries tied to quotes.
- "What did customers say about X": verbatim quotes with links to the second, as an API call, a CLI command and an MCP tool.
- Share links for one insight or a reel of highlights, with expiry, revocation, name redaction and optional playback.
- Deleting a recording or erasing a participant removes files, transcripts, highlights, notes, search entries, insights left without evidence and model suggestions; restoring an older backup deletes them again.
- `quotecase import dovetail` for Dovetail project exports (.zip of JSONL or CSV), a dry run unless `--yes`.
- A JSON API described in `openapi.json`, built from the same table of operations as the pages, the `quotecase` CLI and the MCP server. Every change can run as a dry run.
- Sign-in with a password and a TOTP code, or with one-time email links; API tokens; an audit log; `quotecase backup` and `quotecase restore`; a health endpoint, a Dockerfile and a compose example.

### Security

- Playback links are signed for one recording and one person, expire, and are checked against current membership; share links reach only the recordings they show, and only with playback on.
- Uploads are identified by their bytes, stored under generated names and served with `nosniff`; the uploader's file name is never a path or a program argument.
- whisper.cpp and ffmpeg run without a shell, with argument lists, time limits and no server secrets in their environment, found only on absolute paths; ffmpeg's reader is chosen by the server and limited to local files.
- Full-text queries always include the caller's projects, and typed text is never parsed as query syntax.
- Deleted text is overwritten in the database file (`secure_delete`, FTS5 secure-delete, a WAL checkpoint).
- Transcript text reaches models only as JSON data under fixed instructions; model answers are checked against a fixed shape and the IDs sent, and are never saved without a person.
- Ten wrong TOTP codes with the right password pause password sign-in for that account for 15 minutes, from any address, and email its owner; other sign-in limits are per address, so nobody can lock an account out.
- A restore keeps each account's current password, authenticator and disabled state, signs everyone out, and drops API tokens unless `--keep-api-tokens` (which keeps only tokens that still worked); it erases again the projects, participants and recordings erased since the backup, and lists enabled admins and anything that reverted.
- The MCP server offers no operation that deletes or revokes, even with `--allow-changes`.
- CSRF tokens on every form and session API call, `__Host-` cookies, a content security policy that allows only the server's own script and styles, and rate limits on sign-in, sign-in emails, uploads, playback, share links, model calls and the API.
