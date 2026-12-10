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
- ``bun run start`` – start the bot from ``bootloader.ts``.
- ``bun run dev`` – restart on change.
- ``bun run clean`` (or ``bun run boot -- --clean``) – load the file index without starting WebDAV/web panel and print file attachments that no file references.
- ``bun run clean:remove`` (or ``bun run boot -- --clean --confirm-remove``) – same, but also delete the orphaned attachments from Discord.
- ``bun run test`` (or ``bun test``) – run the test suites with Bun's built-in runner.
- ``bun run test:raw`` / ``test:http`` / ``test:staging`` – run a single suite.

## Cleanup of leftover attachments
If the server stops in the middle of an upload or while chunks of a deleted file are still being removed, the files channel can keep attachments that no file references anymore. The cleanup boot loads the metadata and scans the files channel for them:

```bash
bun run clean
```

It does not start WebDAV, the web panel, the upload staging area or the deletion ticker, and it never writes the metadata. By default it only prints the orphaned attachment names (dry run). Add ``--confirm-remove`` to also delete the messages that hold them from the files channel:

```bash
bun run clean:remove
```

## TLS
To enable HTTPS, set ``ENABLE_HTTPS=true``. Certificate loading:

- By default, files are read from ``CERTS_DIR`` (default: ``./certs``): ``privkey.pem``, ``cert.pem``, ``chain.pem``.
- ``TLS_KEY``, ``TLS_CERT``, ``TLS_CHAIN`` override the corresponding file. Each value can be either a path to a PEM file **or** the PEM content itself.
- ``TLS_CHAIN`` (CA chain) is optional.

Some examples:

```env
ENABLE_HTTPS=true
CERTS_DIR=/etc/dicloud/certs
```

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

Files in discord are not encrypted. Because of this, the server supports encryption via __AES256-GCM__ algorithm. 
To enable encryption:
1. Set ``ENCRYPT`` to ``true`` in ``.env`` file.
2. set ``ENCRYPT_PASS`` to your password. This password will be used to encrypt and decrypt files. \
**WARNING**. If you lose this password, you **WILL NOT** be able to decrypt your files.


## Authorization
You can set authorization for the server. To do this, set ``AUTH`` to ``true`` in ``.env`` file.

Then add your username and password to ``.env`` file. Set ``USERS`` to ``username:password``. You can add multiple users, just separate them with ``,``. For example: ``USERS=username1:password1,username2:password2``. At the moment, only basic authorization is supported. 



# Last steps
Once server started, the webdav server will be available on port 3000: 
```url
http://localhost:3000/dav
```

Windows explorer will support webdav out of the box. You can now [add windows network drive](https://www.maketecheasier.com/map-webdav-drive-windows10/) to http://localhost:3000/dav and use DICloud as a regular drive. 
Or, just use any client you want.

# Limitations

Uploads are streamed: the WebDAV staging folder writes the body straight in provider format (encrypted when encryption is enabled) and the provider uploads that same file while it is still being received. Each Discord chunk is assembled in one ~10 MB memory buffer and sent directly, so no second temporary file is written and upload memory does not grow with the file size. The staging folder is picked by free space with a strong disk preference, so a RAM-backed tmpfs is used mainly when disk candidates are tight; ``--use-ram-fs`` removes that preference. Downloads are streamed from Discord as well, although the runtime can still retain some buffers. Very low memory devices are still not the primary target.

# Known issues

1. Problems with downloading big (~50+ MB) files from **windows** explorer directly. \
This is *limitation* of the windows explorer, which limiting downloading files to *50MB*. This repo contains a registry file, which can be used to increase this limit (up to 4GB). Script may be found in: ***scripts/webdav.reg*** \
If you still having issues with this, i recommend to use [WinSCP](https://winscp.net/eng/index.php) for downloading big files. \
**You can also** download big files directly via http. For example, you can use this url: ``http://localhost:3000/file.ext`` or ``http://localhost:3000/my/path/to/file.ext`` to download file ``file.ext`` from root folder or from ``/my/path/to`` folder respectively.

2. Uploading and downloading big files (~1GB+) is working unstable, so if you really need it, split big file into smaller chunks (lets say 100MB, with any archiver like [7zip](https://www.7-zip.org/) or [WinRAR](https://www.rarlab.com/)) and upload them one by one. After downloading, you can merge them back.  \
Current tested limit for a single file is about 750MB, but i guess it depends on your internet connection.
For now no other solution for this, sorry. 

3. Half-working SSL support. You can use it, but you have to be aware of potential security issues, since TLS_REJECT_UNAUTHORIZED is set to 0 because of some problems which i dont know how to fix for the moment. But if you dont care much about targeted intercetion of your data, you can use it. \
Will do some work in the future to fix this.

4. Not all webdav clients are working as expected. Will do some work in the future to fix this.

# Contributing

Just create a issue or pull request. I will be happy to see any feedback or help.

# Disclaimer
I am not responsible for any consequences, data loss, damage, law violations or any other issues that may arise from using this software.

The software (probably) violates Discord's terms of service, so use it at your own risk.

USE IT AT YOUR OWN RISK.
