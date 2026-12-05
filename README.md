# Dinoctor MCP server

Let Claude, Cursor or any [MCP](https://modelcontextprotocol.io) app direct animated videos in [Dinoctor](https://dinoctor.com), a free desktop video app for Mac and Windows.

You ask in plain words ("make a 30 second video about a dino who loses his sunglasses"), and the AI builds it in the open Dinoctor window while you watch: script, scenes, shots, places, characters, actions, camera moves, lights, on-screen text, voice, music, and the final MP4.

This repo is the MCP server only (the remote control). The video app itself is a separate free download.

## What you need

1. **Dinoctor**, free: [dinoctor.com](https://dinoctor.com) or the [downloads page](https://github.com/Dinoctor/dinoctor-downloads).
2. **Node.js 18 or newer**, if you use `npx` below. (Or skip Node: the app has this same server built in, see [Without Node](#without-node).)

## Set it up

### Claude Desktop

Open Settings, Developer, Edit Config, and add:

```json
{
  "mcpServers": {
    "dinoctor": {
      "command": "npx",
      "args": ["-y", "dinoctor-mcp"]
    }
  }
}
```

Restart Claude Desktop.

### Claude Code (plugin: server plus a directing skill)

The plugin adds the server and a skill that teaches Claude how to direct a good video: plan a hook, pick ids from the style's library, act, move the camera, check every shot with `look_at_shot`, and always ask before spending credits.

Type these two lines in Claude Code, one after the other (works on every version):

```
/plugin marketplace add Dinoctor/dinoctor-mcp
/plugin install dinoctor@dinoctor
```

On Claude Code 2.1.275 or newer you can also do it in one line: `/plugin install dinoctor --marketplace Dinoctor/dinoctor-mcp`. (Searching for "Dinoctor" in the plugin browser finds nothing until the first line has added the marketplace.)

Server only:

```bash
claude mcp add dinoctor --scope user -- npx -y dinoctor-mcp
```

### Cursor

[![Add to Cursor](https://cursor.com/deeplink/mcp-install-dark.svg)](https://cursor.com/en/install-mcp?name=dinoctor&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsImRpbm9jdG9yLW1jcCJdfQ==)

Or add to `~/.cursor/mcp.json` (or your project's `.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "dinoctor": {
      "command": "npx",
      "args": ["-y", "dinoctor-mcp"]
    }
  }
}
```

### Other MCP apps

Any app that runs stdio MCP servers works: the command is `npx -y dinoctor-mcp`.

### Without Node

The Dinoctor app is also the server: in Dinoctor open **Help, Connect to Claude or Cursor...** and click **Add to Claude Desktop**, or point your app at the app itself with the `--mcp` argument:

- Mac: `/Applications/Dinoctor.app/Contents/MacOS/Dinoctor --mcp`
- Windows: `%LOCALAPPDATA%\Programs\Dinoctor\Dinoctor.exe --mcp`

Use one way, not both, or your AI app will see every tool twice.

### The directing skill in other apps

The skill is a plain file: [skills/dinoctor-director/SKILL.md](skills/dinoctor-director/SKILL.md). In Claude Desktop or claude.ai, zip the `dinoctor-director` folder and upload it as a skill in Settings. In other apps, paste it into the project's rules or instructions.

## How it finds Dinoctor

The server talks to the Dinoctor app on your own computer only (127.0.0.1). It never sends anything to the internet by itself.

When the AI calls `open_dinoctor`, the server starts the app if it isn't open:

- Mac: `/Applications/Dinoctor.app` or `~/Applications/Dinoctor.app`
- Windows: `%LOCALAPPDATA%\Programs\Dinoctor\Dinoctor.exe` or `%ProgramFiles%\Dinoctor\Dinoctor.exe`
- Somewhere else (or the Microsoft Store version): set `DINOCTOR_APP` to the full path of the app.

| Setting | What it does |
| --- | --- |
| `DINOCTOR_APP` | Full path to the Dinoctor app, if it isn't in the usual place. |
| `DINOCTOR_PORT` | The port of a Dinoctor that is already open, if you changed it. Normally found by itself. |
| `DINOCTOR_HOME` | Dinoctor's data folder, if you moved it. |

Without the app, the server still starts and lists its tools; calls then answer that Dinoctor isn't open.

## Edit multiple projects headlessly

On Windows and macOS, start one MCP connection per saved `.dino` file. Each connection starts its own Dinoctor engine and headless Chrome profile, so edits to different projects can run in parallel. Install Google Chrome and open Dinoctor once to initialize its engine before using this mode.

Add an entry like this to a stdio MCP client. Give each project its own entry name and use an absolute project path. On Windows, forward slashes work in JSON paths.

```json
{
  "mcpServers": {
    "dinoctor-project-a": {
      "command": "node",
      "args": ["/path/to/dinoctor-mcp/src/server.mjs", "--headless", "/path/to/Project A.dino"]
    },
    "dinoctor-project-b": {
      "command": "node",
      "args": ["/path/to/dinoctor-mcp/src/server.mjs", "--headless", "/path/to/Project B.dino"]
    }
  }
}
```

Run `npm install` in the connector checkout first. With a release that includes this feature, use `npx` with `-y`, `dinoctor-mcp`, `--headless`, and the project path as arguments.

The first tool call that needs the editor starts the worker and opens the configured project. Use `save_project` to persist edits to that file before disconnecting. Headless workers lock their project against other headless workers, so close the file in the desktop app before editing it this way. If the connector was forcibly stopped and left a `.PROJECT.dino.dinoctor-mcp.lock` file alongside the project, check that its worker is closed before removing the lock file and reconnecting.

Headless projects keep media, app settings, and default render outputs in separate folders in the user's private Dinoctor `headless` directory. The default root is `%LOCALAPPDATA%/Dinoctor/headless` on Windows and `~/Library/Application Support/Dinoctor/headless` on macOS. Use Dinoctor's Collect feature to move a project with its media. An older `.PROJECT.dino.dinoctor-mcp-data` folder may contain assets worth preserving from an earlier branch version. If the project uses a saved local style, the worker copies that style into its private library the first time it needs it. Style-builder jobs and edits stay private to that project. The launcher uses the installed engine's startup script, so check compatibility after updating Dinoctor.

`open_dinoctor` and `open_project` report missing media. For a desktop-to-headless handoff, use Dinoctor's **Collect Project** command and configure the `.dino` file in the collected folder. For a headless-to-desktop handoff, call `save_project` and then `collect_project` with a destination directory. Open the collected `.dino` from that folder. Each collection has its own `files` directory for media, and engine settings and credentials stay in private storage.

An installed engine with a build ID gets one reusable working directory per project. Keeping its source paths stable lets Dinoctor reuse an unchanged render bundle after reconnecting. An engine update refreshes the working directory.

| Setting | What it does |
| --- | --- |
| `DINOCTOR_ENGINE` | Overrides engine discovery with the installed engine directory containing `scripts/start-engine.cjs` and `node_modules`. |
| `DINOCTOR_CHROME` | Overrides Chrome discovery with the path to its executable. |
| `DINOCTOR_HEADLESS_HOME` | Overrides private headless storage. Use an absolute directory accessible only to your account. |

## What the AI can do

62 tools, in groups. They match Dinoctor 0.4.6; update the app (Help, Check for updates) to use the newest ones.

- **Start and read**: `open_dinoctor`, `status`, `get_project`, `get_shot`, `go_to`, `how_to`, `directing_guide` (how Dinoctor directs a video: pace, palette, captions, the story inside each shot)
- **Build the video**: `new_project`, `set_style`, `set_format`, `add_scene`, `add_shot`, `remove`, `move`, `duplicate`, `cut_shot`, `rename_scene`, `edit_project`
- **Direct a shot**: `set_cast`, `direct_cast`, `set_text`, `set_camera`, `set_light`, `set_place`, `set_keyframes`, `set_transition`, `shot_move` (a whole camera story inside one shot: spotlight, entrance, reveal, orbit, compare; short versions for reels)
- **Looks and extras**: `add_preset` (hooks, labels, cards, real maps), `set_element` (fog, sparks, light and more), `set_look`, `set_world`, `sound_fx`
- **See it**: `list_styles`, `library`, `look_at_shot` (a picture of any moment plus a list of problems it found: words off the frame or too small, captions on a face, an empty screen, a shot of only words, so the AI checks its own work)
- **Script, voice and sound**: `script` (write, read, assign lines), `voices`, `speak`, `own_voice`, `music`, `sound_effects`
- **Pictures**: `generate_picture` (characters, places, pictures), `generated_pictures`, `put_picture`, `remove_background`, `relight`, `cutout`, `upload`, `generator_account`
- **Styles and starting points**: `my_styles`, `style_job` (build, fix, continue, cancel, status), `rate_style`, `delete_style`, `use_style`, `samples`, `fill_spot`, `templates`, `draw` (characters, objects, places)
- **Files and export**: `render` (start, status, cancel), `list_projects`, `open_project`, `save_project`

## Safe by design

- **Nothing paid happens without you.** Tools that would spend credits (AI pictures, ElevenLabs voices, Claude usage for building styles) first answer with the price. They only go ahead when called again with `confirm: true`, and the AI is told to ask you first.
- **Everything can be undone.** Each change the AI makes is one undo step in Dinoctor, with a note saying what it did.
- **Local only.** The server only talks to the Dinoctor app on your computer.

## Try it

Open your AI app and say:

> Open Dinoctor and make a 20 second pixel-style video: a dino walks into a desert, finds a cactus, and jumps for joy. Look at each shot and fix anything that looks off.

## Develop

```bash
npm install
    npm test          # checks the MCP tool list and launcher configuration without Dinoctor
node test/list-tools.mjs status get_project   # call tools against an open Dinoctor
    node test/headless-integration.mjs "/path/to/Project.dino"   # edits disposable copies on Windows or macOS
```

## License

MIT. This license covers this MCP server only. The Dinoctor app is free to use but is not open source.
