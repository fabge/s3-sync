/** Minimal mock of Obsidian classes imported by unit tests. */

export class App {
	vault = new Vault();
	secretStorage = new SecretStorage();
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

export const Platform = { isMobile: false };

export const requestUrl = (): never => {
	throw new Error('requestUrl is not available in tests');
};

export const setIcon = (): void => {};
export const setTooltip = (): void => {};

export class Notice {
	static messages: string[] = [];

	constructor(message: string) {
		Notice.messages.push(message);
	}

	setMessage(): void {}
	hide(): void {}
}

export class SecretStorage {
	private secrets = new Map<string, string>();

	setSecret(id: string, secret: string): void {
		this.secrets.set(id, secret);
	}

	getSecret(id: string): string | null {
		return this.secrets.get(id) ?? null;
	}

	listSecrets(): string[] {
		return [...this.secrets.keys()];
	}
}

export class Plugin {
	private data: unknown = null;

	constructor(public app: App, public manifest: { id: string }) {}

	async loadData(): Promise<unknown> {
		return this.data;
	}

	async saveData(data: unknown): Promise<void> {
		this.data = structuredClone(data);
	}
}

const fakeElement = (): HTMLElement => ({ empty() {}, addClass() {} }) as unknown as HTMLElement;

type Callback<T> = (value: T) => unknown;

class ValueComponent<T> {
	value!: T;
	private changeHandler: Callback<T> | null = null;

	setValue(value: T): this {
		this.value = value;
		return this;
	}

	getValue(): T {
		return this.value;
	}

	onChange(cb: Callback<T>): this {
		this.changeHandler = cb;
		return this;
	}

	/** Simulates a user edit. */
	async change(value: T): Promise<void> {
		this.value = value;
		await this.changeHandler?.(value);
	}
}

export class TextComponent extends ValueComponent<string> {
	inputEl = { type: 'text', rows: 0, addEventListener() {} };

	setPlaceholder(): this {
		return this;
	}
}

export class TextAreaComponent extends TextComponent {}

export class ToggleComponent extends ValueComponent<boolean> {}

export class DropdownComponent extends ValueComponent<string> {
	addOption(): this {
		return this;
	}
}

export class SecretComponent extends ValueComponent<string> {
	constructor(_app: App, _containerEl: HTMLElement) {
		super();
	}
}

export class ButtonComponent {
	disabled = false;
	text = '';
	private clickHandler: (() => unknown) | null = null;

	setButtonText(text: string): this {
		this.text = text;
		return this;
	}

	setCta(): this {
		return this;
	}

	setWarning(): this {
		return this;
	}

	setDisabled(disabled: boolean): this {
		this.disabled = disabled;
		return this;
	}

	onClick(cb: () => unknown): this {
		this.clickHandler = cb;
		return this;
	}

	async click(): Promise<void> {
		await this.clickHandler?.();
	}
}

/** Records every rendered setting so tests can drive controls by setting name. */
export class Setting {
	static rendered: Setting[] = [];

	name = '';
	components: unknown[] = [];

	constructor(_containerEl: HTMLElement) {
		Setting.rendered.push(this);
	}

	static named(name: string): Setting {
		const matches = Setting.rendered.filter((setting) => setting.name === name);
		const setting = matches[matches.length - 1];
		if (!setting) throw new Error(`No setting named "${name}"`);
		return setting;
	}

	setName(name: string): this {
		this.name = name;
		return this;
	}

	setDesc(): this {
		return this;
	}

	setHeading(): this {
		return this;
	}

	private add<T>(component: T, cb: (component: T) => unknown): this {
		this.components.push(component);
		cb(component);
		return this;
	}

	addText(cb: (component: TextComponent) => unknown): this {
		return this.add(new TextComponent(), cb);
	}

	addTextArea(cb: (component: TextAreaComponent) => unknown): this {
		return this.add(new TextAreaComponent(), cb);
	}

	addToggle(cb: (component: ToggleComponent) => unknown): this {
		return this.add(new ToggleComponent(), cb);
	}

	addDropdown(cb: (component: DropdownComponent) => unknown): this {
		return this.add(new DropdownComponent(), cb);
	}

	addButton(cb: (component: ButtonComponent) => unknown): this {
		return this.add(new ButtonComponent(), cb);
	}

	addComponent<T>(cb: (el: HTMLElement) => T): this {
		this.components.push(cb(fakeElement()));
		return this;
	}
}

export class PluginSettingTab {
	containerEl = fakeElement();

	constructor(public app: App, _plugin: unknown) {}

	hide(): void {}
}
