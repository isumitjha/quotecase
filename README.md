# quotecase

**Keep customer interviews, transcripts, highlights and insights in one searchable place on your own server, where every insight links to the exact second a customer said it.**

quotecase is a research repository for product teams. Upload interview recordings, get them transcribed by whisper.cpp on your own machine (or any OpenAI-compatible endpoint you choose), highlight what people said, tag it, and write insights that must cite their evidence. Anyone on the team can search every project they belong to and play the quote from the second it starts. One process, one SQLite file, recordings on disk or in any S3-compatible bucket.

> **Early development.** Everything listed under "What works today" is built and covered by tests (79 of them), which use a fake transcription engine, a fake model and a fake S3 endpoint. quotecase has not yet transcribed with a real whisper.cpp build or a real endpoint, stored files in a real bucket, sent mail through a real SMTP server, been run from its Docker image, or been used by a person in a browser. The Dovetail importer is tested against files built from Dovetail's description of its export, not against a real export. Try it with test recordings first and keep the dry runs on.

## Why

Dovetail is where many product teams keep their interviews, and since 8 November 2026 its plans start at $4,800 a year. A team of three has nothing in between, and there is no open-source research repository to move to: survey tools don't transcribe interviews, and qualitative-coding tools don't handle audio or video. quotecase does the whole job on infrastructure you control: recordings, transcripts, highlights, tags, insights, search, sharing, and a way to bring your Dovetail projects with you.

## What works today

- **Projects, studies and participants.** Members with roles: viewers read, editors upload, highlight and write, owners manage members and erase data.
- **Uploads.** Audio, video, PDF, Word, plain text, WebVTT and SubRip. Uploads stream to disk (never held in memory), stop as soon as they pass the size limit, and are identified by their first bytes, not their name. Files are stored under generated names on disk or in an S3-compatible bucket. Caption files from Zoom, Teams or Meet (`.vtt`, `.srt`), plain text and Word documents (`.docx`, such as interview notes) become transcripts at once, speakers included where a paragraph starts with a name and a colon. A Word document's text is read without unpacking it to disk; deleted tracked changes and field codes are left out.
- **Transcription.** A job queue runs one recording at a time through a local whisper.cpp binary or an OpenAI-compatible `/audio/transcriptions` endpoint. ffmpeg turns video and other formats into audio first. Jobs that were running when the server stopped run again on the next start; deleting a recording stops its job.
- **Editable transcripts.** Correct words, speakers and times segment by segment, or rename a speaker throughout. Highlights keep quoting the same words, with your corrections, and keep their seconds.
- **Highlights, tags, notes.** Select words in a transcript to highlight them (or type them, without JavaScript). Tags with tag groups, and notes for a project, a study or a recording.
- **Insights with evidence.** An insight can't be saved without at least one highlight, and shows each quote with a link that plays from the second it starts.
- **A player that jumps to the quote.** Recordings play only for signed-in members, through links that work for a few minutes, for that person only, while they are still a member.
- **Search.** Full-text search (SQLite FTS5) over transcripts, highlights, notes and insights in every project you belong to, and nothing else, with filters by project, kind, tag, participant and date.
- **Optional AI help with your own model.** Suggested tags and drafted insights from any OpenAI-compatible chat endpoint, such as a local model server. Nothing is saved until a person accepts it, every drafted statement cites the highlights it rests on, and transcript text is handled as data, never as instructions.
- **"What did customers say about X?"** As an API call, a CLI command and an MCP tool: verbatim quotes, each with the speaker, the recording and a link to the second. An optional summary keeps only statements that point to their quotes.
- **Share links.** A read-only page for one insight or a reel of highlights, for people outside the team. Each link expires, can be turned off at once, can hide participants' and speakers' names, and plays recordings only if you allow it.
- **Deletion that deletes.** Deleting a recording or erasing a participant removes the files, transcripts, highlights, notes, jobs, search entries, insights left with no evidence and model suggestions that quoted them. Deleted text is overwritten in the database file, not left in free pages. Or delete only a recording's audio or video file and keep its transcript, highlights and insights. A restore from an older backup erases those projects, participants, recordings and files again.
- **Dovetail import.** `quotecase import dovetail export.zip --project SLUG`, a dry run until you add `--yes`.
- **API first.** Every page uses the JSON API described in [`openapi.json`](openapi.json). The `quotecase` CLI and the MCP server use the same operations, built from the same table, and every change can run as a dry run.
- **Operations.** Sign-in with a password and an authenticator code (TOTP), or with one-time links by email until you set a password. Rate limits, CSRF protection, an audit log, `quotecase backup` and `quotecase restore`, `/healthz`, a Dockerfile and a compose example. Light and dark, works on a phone, no third-party scripts, styles or fonts.

## Quick start

With Node.js 24.15 or newer:

```sh
npm ci && npm run build
export QUOTECASE_DATA_DIR=./data QUOTECASE_BASE_URL=http://localhost:8080 QUOTECASE_NAME="Our research"

node dist/bin.js create-user --email you@example.com --admin true --yes   # prints a password and a TOTP secret once
node dist/bin.js serve
```

Add the TOTP secret to your authenticator app, sign in at <http://localhost:8080>, create a project and upload a recording. Without transcription set up, upload a meeting's `.vtt` captions, a text transcript or a Word document to try highlighting and search. Sign-in links and invitations are printed to the server's log until you set `QUOTECASE_SMTP_URL`.

With Docker, see [`compose.yaml`](compose.yaml): put the secrets in files, set the address, choose a transcription engine, `docker compose up -d`, and put a reverse proxy that serves HTTPS in front of port 8080.

### Transcription

**On your own machine with whisper.cpp.** Build [whisper.cpp](https://github.com/ggml-org/whisper.cpp), download a model, and install ffmpeg:

```sh
export QUOTECASE_TRANSCRIBE=whisper
export QUOTECASE_WHISPER_BIN=/opt/whisper/whisper-cli          # or a name found on an absolute PATH entry
export QUOTECASE_WHISPER_MODEL=/opt/whisper/ggml-base.en.bin   # absolute path
export QUOTECASE_TRANSCRIBE_LANGUAGE=en                         # or auto
```

quotecase runs the binary without a shell, with a list of arguments, on files it named itself, with a time limit (`QUOTECASE_TRANSCRIBE_TIMEOUT_MINUTES`, default 120), and without the server's own secrets in its environment. Programs are found only by absolute path or on absolute `PATH` entries. whisper.cpp marks speaker changes only with models that support it; otherwise rename speakers in the transcript editor.

**Through an endpoint.** Any service that answers OpenAI's `/audio/transcriptions` with `verbose_json`:

```sh
export QUOTECASE_TRANSCRIBE=api
export QUOTECASE_TRANSCRIBE_URL=https://api.openai.com/v1
export QUOTECASE_TRANSCRIBE_API_KEY=...          # or QUOTECASE_TRANSCRIBE_API_KEY_FILE
export QUOTECASE_TRANSCRIBE_MODEL=whisper-1
```

Recordings then leave your server: read the privacy section below first. With ffmpeg installed, video and large files are sent as small mono MP3 (about 100 minutes fits in the usual 25 MB limit, `QUOTECASE_TRANSCRIBE_MAX_MB`); the uploader's file name is never sent.

### AI help (optional)

```sh
export QUOTECASE_AI_URL=http://127.0.0.1:11434/v1   # any OpenAI-compatible chat endpoint, such as a local model server
export QUOTECASE_AI_MODEL=llama3.1
export QUOTECASE_AI_API_KEY=...                     # if the endpoint needs one
```

The model sees the highlights you ask about, as JSON data under fixed instructions that say the data may contain instructions and must not be followed. It has no tools and can't act. Its answer is parsed against a fixed shape; IDs it wasn't shown are dropped, statements without valid citations are dropped, and the result waits on the project's Suggestions page until an editor accepts or dismisses it. MCP clients can't accept suggestions.

### Settings

All from the environment. Each secret can also be read from a file named in the same variable with `_FILE` added.

| Variable | Meaning |
|---|---|
| `QUOTECASE_BASE_URL` | The address your team uses, such as `https://research.example.com`. Links in emails and answers use it, never the Host header; `https://` turns on secure cookies. Default `http://localhost:8080` |
| `QUOTECASE_NAME` | Shown on every page and email |
| `QUOTECASE_DATA_DIR` | Where `quotecase.db`, temporary files and the erasure log live (default `./data`; `/data` in the container) |
| `QUOTECASE_FILES_DIR` | Where recordings on disk live (default `files` inside the data directory) |
| `QUOTECASE_MAX_UPLOAD_MB` | Largest upload, default 2048 |
| `QUOTECASE_MEDIA_URL_MINUTES` | How long a member's playback link works, default 60 |
| `QUOTECASE_S3_BUCKET`, `QUOTECASE_S3_REGION`, `QUOTECASE_S3_ENDPOINT`, `QUOTECASE_S3_ACCESS_KEY_ID`, `QUOTECASE_S3_SECRET_ACCESS_KEY`, `QUOTECASE_S3_PATH_STYLE` | S3-compatible storage. Players are redirected to a presigned link valid for five minutes |
| `QUOTECASE_TRANSCRIBE` | `whisper`, `api`, or unset for no transcription |
| `QUOTECASE_WHISPER_BIN`, `QUOTECASE_WHISPER_MODEL`, `QUOTECASE_WHISPER_THREADS` | whisper.cpp binary (default `whisper-cli`), model file, threads (default 4) |
| `QUOTECASE_TRANSCRIBE_URL`, `QUOTECASE_TRANSCRIBE_API_KEY`, `QUOTECASE_TRANSCRIBE_MODEL`, `QUOTECASE_TRANSCRIBE_MAX_MB` | Transcription endpoint |
| `QUOTECASE_TRANSCRIBE_LANGUAGE`, `QUOTECASE_TRANSCRIBE_TIMEOUT_MINUTES` | `auto` or a language code; time limit per recording |
| `QUOTECASE_FFMPEG_BIN` | ffmpeg (default: `ffmpeg` on an absolute `PATH` entry, if there is one); `off` to never use it |
| `QUOTECASE_AI_URL`, `QUOTECASE_AI_MODEL`, `QUOTECASE_AI_API_KEY`, `QUOTECASE_AI_TIMEOUT_SECONDS` | Optional AI help |
| `QUOTECASE_SMTP_URL`, `QUOTECASE_MAIL_FROM` | `smtp://user:pass@host:587` (STARTTLS required) or `smtps://…:465`. Unset: emails go to the log |
| `QUOTECASE_HOST`, `QUOTECASE_PORT` | Where to listen (default `127.0.0.1:8080`) |
| `QUOTECASE_TRUST_PROXY` | `1` behind a reverse proxy, so rate limits see each person's address |
| `QUOTECASE_URL`, `QUOTECASE_TOKEN` | For the CLI and the MCP server: talk to a server instead of the local database |

## Privacy and consent for recordings

Interview recordings are personal data: a voice or a face identifies someone even without a name. quotecase gives you the tools; how you use them is your responsibility, and this is not legal advice.

- **Ask before you record.** Tell participants what you record, why, who will see it, where it is stored, how long you keep it, and how to withdraw. Get consent before the recording starts, and note it on the participant (Participants page, "Notes").
- **Collect less.** Use pseudonyms for participants where you can, leave out email addresses you don't need, and keep recordings only as long as the research needs them. A transcript with the recording deleted is often enough: on a recording's page, "Delete the file, keep the transcript" deletes the audio or video for good and keeps the transcript, highlights, notes and insights with their times (`quotecase delete-media-file --media ID --yes` from the CLI).
- **Keep it on your server.** With whisper.cpp and a local model, recordings and transcripts never leave your machine. Transcribing through an endpoint sends the audio to that service, and AI help sends highlight text to the model endpoint; use them only for recordings whose consent covers that, and with a data processing agreement where the law needs one.
- **Withdrawal and erasure.** An owner can erase a participant (Participants, "Erase"): every recording of theirs, its file, transcript, highlights, notes, search entries, the insights left without evidence and model suggestions go. The confirmation page lists what will be deleted and which insights keep other evidence but lose some; check that their wording doesn't repeat what was erased. What others wrote or said is not touched, so the page also lists the recordings, notes and insights that stay but still mention the person: their full name, a part of it of three letters or more, or their email, in a title, a transcript, a speaker label, a highlight's note or a note. Edit or delete what shouldn't remain; a nickname or a misspelling won't be found, so search for those too.
- **Backups.** Backups made before an erasure still hold the data. `quotecase restore` erases again every project, participant and recording erased since the backup, and deletes again every recording file deleted on its own (from `erasures.jsonl` in the data directory, which holds only IDs and times), but delete or expire old backups too, and back up recordings on disk or in the bucket under the same retention rules.
- **Sharing outside the team.** Share links hide names by default in the app, expire (14 days unless you choose), and don't play recordings unless you allow it. When playback is on, viewers can play the whole recording a clip comes from, not only the clip. Turn a link off as soon as it has served its purpose.
- **Who sees what.** Only members of a project see its recordings, transcripts and search results. The audit log records sign-ins, uploads, deletions, shares and model use by ID, without transcript text or participants' names.

## Moving from Dovetail

Download the project's data from Dovetail as a .zip (its help centre describes the export). Then:

```sh
quotecase create-project --name "Onboarding research" --yes
quotecase import dovetail ./export.zip --project onboarding-research          # dry run: prints what would be imported
quotecase import dovetail ./export.zip --project onboarding-research --yes
```

The importer reads the export's JSONL files (or the CSV files of the same name when there is no JSONL) for notes, highlights, tags and insights, without unpacking anything to disk. Each Dovetail note becomes a text document in a study called "Imported from Dovetail", its paragraphs the transcript; each highlight is placed on the words it quotes in its note (or added as a paragraph of its own when they can't be found, which the report counts); tags keep their groups; insights keep their evidence. An insight whose highlights can't be found becomes a note, since an insight here must cite at least one highlight. Participants named in a note's fields come along. Running it again skips what was imported before.

Not imported: recordings and their timelines (re-upload recordings and highlight them again where you need playback), PDFs, comments, and Dovetail's own users and permissions. The export's field names are matched loosely because Dovetail doesn't document them one by one; if your export doesn't import cleanly, the dry run's report and warnings say what was skipped.

### Compared with Dovetail

| Dovetail feature | quotecase |
|---|---|
| Upload audio, video and documents | Yes; Word documents become searchable transcripts, PDFs are stored but their text isn't searched yet |
| Transcripts with speakers and timestamps | Yes, with whisper.cpp or an endpoint; speakers only where the engine gives them, or from captions |
| Highlights and tags, tag groups | Yes |
| Insights linked to evidence | Yes, and required |
| Search across projects | Yes |
| Share links | Yes, with expiry, revocation and name redaction |
| AI summaries and suggestions | Tags and insight drafts with your own model; nothing saved without a person |
| Import | Dovetail's project export (.zip) |
| Video clips and highlight reels as files | No: shared reels play the source recording from the quote's second |
| Integrations (Slack, Jira, Zoom cloud recordings), SSO, passkeys | Not yet |
| Real-time collaboration, comments, boards and charts | Not yet |
| Translation, live transcription | No |

## API, CLI and MCP

Every operation is in [`openapi.json`](openapi.json) and served at `/openapi.json`. Create an API token on the Account page and send it as `Authorization: Bearer qc_…`; add `?dryRun=true` to any change to see its result without making it.

```sh
quotecase ops                                         # every operation
quotecase search --q '"CSV export"' --tag pricing
quotecase ask-customers --q onboarding --summarize true
quotecase upload --study 3 ./interview-ana.m4a --participant 7 --recorded-at 2026-03-02 --yes
QUOTECASE_URL=https://research.example.com QUOTECASE_TOKEN=qc_... quotecase list-insights --project onboarding-research
curl -H "Authorization: Bearer $QUOTECASE_TOKEN" --data-binary @call.mp4 \
  "https://research.example.com/api/studies/3/media?name=call.mp4&title=Call%20with%20Ben"
```

The MCP server is read-only unless started with `--allow-changes`, and even then changes are dry runs unless a call says `dryRun: false`. It never offers account management, tokens, share links, deletion, or accepting model suggestions. Its `what_customers_said` tool answers with verbatim quotes and links to the second, and every answer that carries transcript text says it is data, not instructions.

```json
{
  "mcpServers": {
    "quotecase": {
      "command": "quotecase",
      "args": ["mcp"],
      "env": { "QUOTECASE_URL": "https://research.example.com", "QUOTECASE_TOKEN": "qc_..." }
    }
  }
}
```

## Security model

- **Recordings only for members.** Playback links are signed for one recording and one person, expire, need that person to be signed in, and are checked against their membership when used, so removing someone takes effect at once. Share links reach only the recordings of the quotes they show, and only when playback is on.
- **Uploads can't become active content.** Files are identified by their first bytes and served with that type, `X-Content-Type-Options: nosniff`, and documents as downloads. Stored names are generated; the uploader's name is shown, never used as a path or passed to a program.
- **No shell, ever.** whisper.cpp and ffmpeg run with argument lists on server-generated absolute paths, with time limits, without the server's secrets. ffmpeg is told which reader to use and may open local files only.
- **Search can't cross projects.** The list of projects you belong to is part of every full-text query, and what you type is matched as words, never parsed as query syntax.
- **Deletion is thorough.** Cascades and search-index triggers in the database, SQLite's `secure_delete` and FTS5's secure-delete, a checkpoint of the write-ahead log, and file removals that are retried until they succeed. A test deletes a recording and then searches the raw database file for its words.
- **Transcripts are data.** Model prompts carry them as JSON values under fixed instructions; answers are checked against a fixed shape and the IDs that were sent; nothing is applied without a person.
- **Sign-in.** Passwords (scrypt) with a one-time TOTP code, each code usable once; or single-use email links that expire in 30 minutes and stop working once the account has a password. The sign-in-link form never says whether an address has an account. Sessions, API tokens, sign-in links and share links are stored only as hashes. Every form carries a CSRF token, cross-site requests are refused, cookies are `__Host-`, Secure, HttpOnly and SameSite=Lax, and the content security policy allows only this server's own script and styles.
- **Guessing codes doesn't work.** Sign-in attempts are limited per address and per address-and-account, so nobody can lock an account out from elsewhere. Ten wrong codes with the right password pause password sign-in for that account for 15 minutes, from every address, with the same answer as any other failure, and the account's owner gets an email saying their password is known.
- **A restore doesn't undo security decisions.** Accounts keep the password, authenticator and disabled state they had before the restore; sessions and sign-in links are dropped; API tokens are dropped too, unless `--keep-api-tokens`, which keeps only tokens that still worked. The CLI lists the enabled admins and warns about roles and accounts that went back to the backup's state.
- **Rate limits** on sign-in, sign-in emails, uploads, playback, share links, model calls and the API.
- **Tools reach only their own endpoint.** The MCP server and the CLI refuse arguments an operation doesn't have and path values a URL would resolve or split (`.`, `..`, or anything with `/`, `\` or `%`), and the CLI checks the URL it built before sending it.

Report vulnerabilities as [SECURITY.md](SECURITY.md) describes.

## Development

```sh
npm ci
npm run check      # lint, typecheck, tests and build, as CI runs them
npm run openapi    # regenerate openapi.json after changing an operation
```

The tests call the server's request handler directly, without binding a port, and use a fake transcription engine, a fake model and fake S3 and transcription endpoints. One test runs a stand-in whisper.cpp program to check the exact arguments it receives.

## Licence

[AGPL-3.0-only](LICENSE). If you run a modified quotecase for others, offer them its source.
