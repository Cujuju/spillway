export interface PluginOAuthProvider {
  id: string;
  label: string;
}

export interface InstalledPlugin {
  id: string;
  name: string;
  version: string | null;
  enabled: boolean;
  loaded: boolean;
  oauthProviders: PluginOAuthProvider[];
}

export interface PluginList {
  supported: boolean;
  plugins: InstalledPlugin[];
}

export interface StorePlugin {
  id: string;
  name: string;
  description: string;
  author: string;
  version: string;
  repository: string;
  homepage: string | null;
  tags: string[];
  installed: boolean;
  installedVersion: string | null;
  updateAvailable: boolean;
}
