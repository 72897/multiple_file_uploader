# Resumable file uploader

Uploads several files at once and continues after a lost connection instead of starting again.

## The problem it solves

A large upload that breaks at 95 percent usually starts again from zero. On a weak connection a big file may never arrive.

**What users run into**

- One failed file stops or hides the state of the others
- There is no way to pause an upload to free the connection
- A page that shows only a spinner gives no idea of the time left

## Features

- Several uploads at the same time, each with its own progress, speed and time left
- Pause, resume, retry and cancel
- Unfinished uploads can be resumed for a day and are then removed
- Files are sent in parts, and an interrupted upload continues at the last saved byte
- Drag and drop
- Rename files and check their SHA-256 checksum
- Interrupted downloads can continue, because the server sends parts of a file
- List of stored files with search, sorting, download and delete

## Built with

- Node.js server with no dependencies
- HTML, CSS and JavaScript

## Run it locally

```bash
git clone https://github.com/72897/multiple_file_uploader.git
cd multiple_file_uploader
npm start
```

Open http://127.0.0.1:3000. Tests: `npm test`

| Setting | Default | Meaning |
| --- | --- | --- |
| `PORT` | `3000` | Port of the server |
| `HOST` | `127.0.0.1` | Address to listen on |

There is no login, so the server listens only on your own computer. Put it behind a login before you open it to others. The size limit is 200 MB for each file.

## Credit

The first version of the page follows a [CodingNepal](https://www.codingnepalweb.com) tutorial. The server, resuming and file list were added here.

## Author

Kunal Singh, [github.com/72897](https://github.com/72897)
