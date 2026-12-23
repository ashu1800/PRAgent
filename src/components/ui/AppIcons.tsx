import { Code2 } from "lucide-react";

export const IDE_ICON_FILES: Record<string, string> = {
  vscode: "vscode.svg",
  "vscode-insiders": "vscode-insiders.svg",
  cursor: "cursor.svg",
  windsurf: "windsurf.svg",
  trae: "trae.svg",
  zed: "zed.svg",
  sublime: "sublime.svg",
  "android-studio": "android-studio.svg",
  idea: "idea.svg",
  pycharm: "pycharm.svg",
  webstorm: "webstorm.svg",
  goland: "goland.svg",
  clion: "clion.svg",
  rider: "rider.svg",
  datagrip: "datagrip.svg",
  phpstorm: "phpstorm.svg",
  rubymine: "rubymine.svg",
  "visual-studio": "visual-studio.svg",
};

export const IdeIcon = ({ id, className }: { id: string; className?: string }) => {
  const file = IDE_ICON_FILES[id];
  if (!file) {
    return <Code2 className={className} aria-hidden="true" data-app-icon={id} />;
  }
  return (
    <img
      src={`/app-icons/${file}`}
      className={className}
      alt=""
      aria-hidden="true"
      draggable={false}
      data-app-icon={id}
    />
  );
};

export const FileManagerIcon = ({ className }: { className?: string }) => (
  <svg viewBox="0 0 24 24" className={className} aria-hidden="true" data-app-icon="file-manager">
    <defs>
      <linearGradient id="pragent-folder-back" x1="12" y1="4" x2="12" y2="9" gradientUnits="userSpaceOnUse">
        <stop stopColor="#FFD152" />
        <stop offset="1" stopColor="#FFB83D" />
      </linearGradient>
      <linearGradient id="pragent-folder-front" x1="12" y1="8" x2="12" y2="20" gradientUnits="userSpaceOnUse">
        <stop stopColor="#FFE155" />
        <stop offset="1" stopColor="#FFB45F" />
      </linearGradient>
    </defs>
    <path d="M2.5 5.8A1.8 1.8 0 0 1 4.3 4h4.9c.48 0 .94.19 1.28.53l1.4 1.4c.34.34.8.53 1.28.53h6.54A1.8 1.8 0 0 1 21.5 8.26V9h-19V5.8Z" fill="url(#pragent-folder-back)" />
    <rect x="2.5" y="8" width="19" height="12" rx="1.8" fill="url(#pragent-folder-front)" />
    <path d="M2.5 9.8h19v1.2h-19V9.8Z" fill="#FFF1A8" fillOpacity=".7" />
  </svg>
);

export const VscodeIcon = ({ className }: { className?: string }) => (
  <svg viewBox="0 0 24 24" className={className} aria-hidden="true" data-app-icon="vscode">
    <path
      d="M23.15 2.587L18.21.21a1.494 1.494 0 0 0-1.705.29l-9.46 8.63-4.12-3.128a.999.999 0 0 0-1.276.057L.327 7.261A1 1 0 0 0 .326 8.74L3.899 12 .326 15.26a1 1 0 0 0 .001 1.479L1.65 17.94a.999.999 0 0 0 1.276.057l4.12-3.128 9.46 8.63a1.492 1.492 0 0 0 1.704.29l4.942-2.377A1.5 1.5 0 0 0 24 20.06V3.939a1.5 1.5 0 0 0-.85-1.352zm-5.146 14.861L10.826 12l7.178-5.448v10.896z"
      fill="#007ACC"
    />
  </svg>
);
