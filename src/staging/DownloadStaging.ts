import { Readable } from "stream";
import BaseProvider, { type IByteRange } from "../provider/BaseProvider.js";
import { IFile } from "../file/IFile.js";

/**
 * EMPTY PLACEHOLDER for the download-side staging layer.
 *
 * Uploads go network -> disk -> provider (see StagingArea). Downloads still stream straight from the
 * provider, except for a file whose upload is still being flushed: its complete local copy is served from
 * the upload staging area (see WebdavFileSystem._openReadStream). This class is only the seam where the symmetric pipeline
 * provider -> disk -> network belongs, so that the read path already goes through a single place and the
 * end user never notices whether or not the layer is active.
 *
 * Intended shape, mirroring the upload side one to one:
 *  - `openReadStream(path, file)` registers a download session and returns a reader that follows a
 *    "provider -> disk" flusher the same way StagedFileReader follows the disk writer (wake-up per block,
 *    one block of memory, any file size);
 *  - a file that is being downloaded, or was downloaded recently, is served from the local disk instead of
 *    the provider;
 *  - the same "no fs access for `ttlMs`" rule deletes downloaded files;
 *  - a closed response stream cancels the download, the partial file is kept until the TTL expires.
 *
 * Nothing here changes behaviour yet; every method is a pass-through or a no-op.
 */
export default class DownloadStaging {
    public constructor() {
        // TODO: accept the same StagingOptions (folder, block size) as the upload staging.
    }

    public async init(): Promise<void> {
        // TODO: create the download staging folder, adopt leftovers from a previous process, start the sweeper
        // (see StagingArea.init).
    }

    /**
     * Opens a read stream for a file that is stored in the provider.
     * @param file valid file struct
     * @param provider provider the file is stored in
     * @returns read stream with the (decrypted) file content
     */
    public async openReadStream(file: IFile, provider: BaseProvider, range?: IByteRange): Promise<Readable> {
        // TODO: route through a "provider -> disk -> network" session and serve the reader from disk.
        // Direct streaming from the provider, as before.
        return await provider.createReadStream(file, range);
    }

    public async whenSettled(_path: string): Promise<void> {
        // TODO: wait until a download that is currently being staged for this path has finished.
    }

    public async stop(): Promise<void> {
        // TODO: stop the sweeper and cancel live download sessions.
    }
}
