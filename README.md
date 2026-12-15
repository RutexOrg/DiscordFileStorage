## Contents
- [DICloud](#dicloud)
- [State and details](#state-and-details)
- [How to setup and play with this](#how-to-setup-and-play-with-this)
   - [Discord server creation](#discord-server-creation)
   - [Bot Creation](#bot-creation)
   - [Setup](#setup)
   - [SSL](#ssl)
   - [Encryption](#encryption)
   - [Authorization](#authorization)
- [Last steps](#last-steps)
- [Web panel uploads](#web-panel-uploads)
- [rclone (HTTP endpoint)](#rclone-http-endpoint)
- [Known issues](#known-issues)
- [Limitations](#limitations)
- [Contributing](#contributing)
- [Disclaimer](#disclaimer)
---


# DICloud
File manager that allows you to upload and download files to and from Discord and manage them in various file managers via webdav protocol. 

Yes, even ***above 10MB***. Currently tested about 750MB for a single file and 9 GB in multifile mode.

Supported functions: 
- Manage files (Upload, Download, Delete, Rename, Move, Modify)
- Manage folders (Create, Delete, Rename, Move)

# State and details
Not even alpha. **Created for fun and ONLY for fun**. Dont use it as important storage, since it *active development, contains bugs, LOT of _bugs_ and im still making LOT of breaking changes*. Use it only for testing and playing around.

Please look at the [Known issues](#known-issues) section for more information.


Has been tested __MAINLY__ on Windows 10 and on some third party webdav clients: OwlFiles (Android), WinSCP (Windows), dolphin (Linux). 


# How to setup and play with this

## Discord server creation
Create a Guild (server) for the bot to use. Save its id. You can also use existing server.

## Bot Creation
Create a bot with admin permissions and invite it to your server. If you already have a bot, you can use it.
1. [Create](https://discord.com/developers/applications) a app.
3. Once you created app, you should be in the app menu. Go to ``BOT`` tab and create a bot.
2. Once you created bot and you on bot page, click to ```Show Token```. Save your bot token.
4. Once you saved your token, scroll to the bottom to ``Privileged Gateway Intents``. 
5. Enable ``MESSAGE CONTENT INTENT``. 
6. Goto ``OAuth2/Url-Generator`` tab and select ``bot`` scope.
7. Scroll down to ``Bot Permissions`` and select ``Administrator``.
8. In the bottom you will find url.  Your url should look like this: ``https://discord.com/api/oauth2/authorize?client_id=YOUR_CLIENT_ID&permissions=8&scope=bot``.
Copy the link and visit it. Follow the instructions to invite the bot to your server.

## Setup
1. Install [Bun](https://bun.sh/).
2. Clone this repo.
3. Navigate to the root of the project and run ``bun install``.
4. Create a file named ``.env`` in the root of the project. There example file ``env.example``, so you can just copy it and rename to ```.env```. You should fill the file with your data (token, server id). Other settings are optional and documented in the file. \
__If you dont have opportunity to use .env file, you can set environment variables instead, they should have the same names as in `.env.example` file.__

5. To run the bot, run ``bun run boot`` (or ``bun run start``). Bun runs the TypeScript sources directly, so no build step is required. Add ``--use-ram-fs`` to ignore the disk-vs-RAM staging preference and stage on whichever candidate has the most free space.

Other useful commands (all run with Bun):
- ``bun start`` – start the bot from ``bootloader.ts``.
- ``bun dev`` – restart on change.
- ``bun clean`` (or ``bun run boot -- --clean``) – load the file index without starting WebDAV/web panel and print file attachments that no file references.
- ``bun clean:confirm`` (or ``bun run boot -- --clean --confirm-clean``) – same, but also delete the orphaned attachments from Provider.
- ``bun test`` – run the test suites with Bun's built-in runner.

## Cleanup of leftover attachments
If the server stops in the middle of an upload or while chunks of a deleted file are still being removed, the files channel can keep attachments that no file references anymore. The cleanup boot loads the metadata and scans the files channel for them:

```bash
bun run clean
```

It does not start WebDAV, the web panel, the upload staging area or the deletion ticker, and it never writes the metadata. By default it only prints the orphaned attachment names (dry run). Add ``--confirm-clean`` to also delete the messages that hold them from the files channel:

```bash
bun run clean:confirm
```

## TLS
To enable HTTPS, set ``ENABLE_HTTPS=true`` and point ``TLS_KEY`` and ``TLS_CERT`` at your certificate files. Each value can be either a path to a PEM file **or** the PEM content itself. ``TLS_CHAIN`` (CA chain) is optional.

```env
ENABLE_HTTPS=true
TLS_KEY=/etc/dicloud/certs/privkey.pem
TLS_CERT=/etc/dicloud/certs/cert.pem
TLS_CHAIN=/etc/dicloud/certs/chain.pem
```

```env
ENABLE_HTTPS=true
TLS_KEY="-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----"
TLS_CERT="-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----"
```

## Encryption

Files in Discord are not encrypted by Discord itself, so the server can encrypt them with __AES256-GCM__ before uploading. To enable encryption, set ``ENCRYPT_PASS`` to your password in ``.env``. If it is not set, files are stored as-is. \
**WARNING**. If you lose this password, you **WILL NOT** be able to decrypt your files.


## Authorization
You can set authorization for the server by adding your users to ``.env``. Set ``USERS`` to ``username:password``. You can add multiple users, just separate them with ``,``. For example: ``USERS=username1:password1,username2:password2``. If ``USERS`` is not set, there is no authorization. At the moment, only basic authorization is supported.


# Last steps
Once server started (the web panel URL is printed in the log), on port 3000 by default:
```url
WebDAV:    http://localhost:3000/dav
Web panel: http://localhost:3000/
Rclone http endpoint: http://localhost:3000/http
```


# Web panel uploads
Open the web panel in a browser (``http://localhost:3000/``) and navigate to a folder. Files can be uploaded three ways, always into the folder being viewed:

- the **Upload files** button (multiple files), or **Upload folder** to pick a whole folder tree;
- **drag & drop** files or folders anywhere onto the page;
- the **New folder** button to create a folder first.

A small panel in the corner tracks every upload with progress and a cancel button, and the listing refreshes itself when an upload finishes. Dropped folders keep their relative paths (parent folders are created as needed).

Uploads stream through the same staging pipeline as WebDAV PUTs (network -> disk -> Discord), so the browser request ends as soon as the bytes are on disk and the listing already shows the final size while Discord catches up. If ``USERS`` is set, the panel upload uses the same basic-auth credentials as everything else.

Under the hood the panel sends a raw-body ``PUT /api/upload?path=/folder/name.bin``. The same PUT works directly on the HTTP endpoint below, e.g. ``curl -T file.bin http://localhost:3000/http/folder/file.bin`` (``201`` for a new file, ``200`` for an overwrite).

# rclone (HTTP endpoint)
The server exposes a plain-HTTP endpoint that [rclone's ``http`` backend](https://rclone.org/http/) can read, so DICloud can be used as a normal rclone remote for downloads, syncs-to-local and size/listing checks.
- the dedicated mount, by default ``http://localhost:3000/http/`` (configurable with ``HTTP_PATH``, set it to ``none`` to disable the mount);
- the panel root itself, ``http://localhost:3000/``, when the client is not a browser. Both serve the same files.

## Connecting rclone

With a config-file remote (``rclone config`` -> New remote -> type ``http`` -> URL ``http://localhost:3000/http/``):

```bash
rclone lsd   remote:              # list folders
rclone ls    remote:folder        # list files in a folder
rclone size  remote:              # total size / file count
rclone copy  remote:folder ./local  # download a folder
rclone sync  remote:folder ./local  # mirror a folder locally (deletes local extras)
rclone cat   remote:folder/file.txt
```

Without a config file, pass ``--http-url``:

```bash
rclone lsd  --http-url http://localhost:3000/http/ :http:
rclone ls   --http-url http://localhost:3000/ :http:folder
rclone copy --http-url http://localhost:3000/http/ :http:folder ./local
```

If ``USERS`` is set, embed the credentials in the URL (``http://user:pass@localhost:3000/http/``) or pass them with ``--http-headers``. The configured URL does not need a trailing slash: slash-less directory URLs redirect to their ``/`` form, which is what rclone's probing ``HEAD`` request expects.

## What the endpoint implements

Implemented:

- Directory listings — browsing folders and files.
- File downloads — whole files and individual parts of files.
- File information — size, modification time and type.

Not implemented:

- File hashes / checksums.
- Uploading, deleting or modifying files with rclone through this endpoint (its ``http`` backend is read-only by design; use WebDAV for uploads).

## Read-only: uploading with rclone

rclone's http backend is **read-only by design** (upstream): ``rclone copy ./local remote:`` against this endpoint fails with ``http remotes are read only``, and so do delete/mkdir through it. This endpoint accepts ``PUT`` itself, but that is for browsers and ``curl``:

```bash
curl -T file.bin http://localhost:3000/http/folder/file.bin   # 201 new, 200 overwrite
```

To upload *with rclone*, use its ``webdav`` backend against the WebDAV server instead (a second remote, type ``webdav``, URL ``http://localhost:3000/dav``) — uploads then go through the same staging pipeline as the web panel.

# Known issues

1. Problems with downloading big (~50+ MB) files from **windows** explorer directly. \
This is *limitation* of the windows explorer, which limiting downloading files to *50MB*. This repo contains a registry file, which can be used to increase this limit (up to 4GB). Script may be found in: ***scripts/webdav.reg*** \
If you still having issues with this, i recommend to use [WinSCP](https://winscp.net/eng/index.php) for downloading big files. \
**You can also** download big files directly via http. For example, you can use this url: ``http://localhost:3000/file.ext`` or ``http://localhost:3000/my/path/to/file.ext`` to download file ``file.ext`` from root folder or from ``/my/path/to`` folder respectively.

2. Uploading and downloading big files (~1GB+) is working unstable, so if you really need it, split big file into smaller chunks (lets say 100MB, with any archiver like [7zip](https://www.7-zip.org/) or [WinRAR](https://www.rarlab.com/)) and upload them one by one. After downloading, you can merge them back.  \
Current tested limit for a single file is about 750MB, but i guess it depends on your internet connection.
For now no other solution for this, sorry. 

3. Not all webdav clients are working as expected. Will do some work in the future to fix this.

# Contributing

Feel free to create a issue or pull request.

# Disclaimer
I am not responsible for any consequences, data loss, damage, law violations or any other issues that may arise from using this software.

The software violates Discord's terms of service, so USE IT AT YOUR OWN RISK.