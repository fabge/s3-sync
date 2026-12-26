/** Minimal mock of Obsidian classes imported by unit tests. */

export class App {
	vault!: Vault;
}

export class Modal {
	constructor(public app: App) {}

	setTitle(): void {}

	open(): void {
		this.onOpen();
	}

	onOpen(): void {}
}

export class Vault {
	private files: Map<string, MockFile> = new Map();
	configDir = '.obsidian';

	getFiles(): TFile[] {
		return Array.from(this.files.values());
	}

	async readBinary(file: TFile): Promise<ArrayBuffer> {
		const content = (file as MockFile).content || '';
		return new TextEncoder().encode(content).buffer;
	}

	_addFile(path: string, content: string): TFile {
		const file = new MockFile(path, content);
		this.files.set(path, file);
		return file;
	}
}

export class TAbstractFile {
	path!: string;
	name!: string;
}

export class TFile extends TAbstractFile {
	basename!: string;
	extension!: string;
	stat!: FileStats;
}

export class TFolder extends TAbstractFile {}

export interface FileStats {
	ctime: number;
	mtime: number;
	size: number;
}

class MockFile extends TFile {
	content: string;

	constructor(path: string, content = '') {
		super();
		this.path = path;
		this.content = content;

		const parts = path.split('/');
		this.name = parts[parts.length - 1] ?? '';

		const dotIndex = this.name.lastIndexOf('.');
		if (dotIndex > 0) {
			this.basename = this.name.substring(0, dotIndex);
			this.extension = this.name.substring(dotIndex + 1);
		} else {
			this.basename = this.name;
			this.extension = '';
		}

		this.stat = {
			ctime: Date.now(),
			mtime: Date.now(),
			size: content.length,
		};
	}
}
