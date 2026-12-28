import obsidianmd from "eslint-plugin-obsidianmd";
import { defineConfig, globalIgnores } from "eslint/config";

export default defineConfig(
	{
		languageOptions: {
			parserOptions: {
				projectService: {
					allowDefaultProject: [
						'manifest.json'
					]
				},
				tsconfigRootDir: import.meta.dirname,
				extraFileExtensions: ['.json']
			},
		},
	},
	...obsidianmd.configs.recommended,
	{
		// TypeScript reports unknown names itself.
		rules: { "no-undef": "off" },
	},
	{
		// The headless CLI shares this client and has no window.
		files: ["src/storage/S3Provider.ts"],
		rules: { "obsidianmd/prefer-window-timers": "off" },
	},
	globalIgnores([
		"node_modules",
		"dist",
		"coverage",
		"tests",
		"cli",
		"esbuild.config.mjs",
		"eslint.config.js",
		"vitest.config.mjs",
		"main.js",
	]),
);
