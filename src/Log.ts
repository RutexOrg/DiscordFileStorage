export default class Log {
	private static get silent(): boolean {
		return process.env["DICLOUD_LOG"] === "silent";
	}

	public static info(message: any, ...args: any[]) {
		if (this.silent) {
			return;
		}
		console.log(message, ...args)
	}

	static error(message: any, ...args: any[]) {
		console.error(message, ...args)
	}
}