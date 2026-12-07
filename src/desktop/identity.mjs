import path from 'node:path';

export const DESKTOP_APP_ID = 'lop-spec.PiWebDesktop';

// The shell owns its icon: renderer/favicon layout can change independently.
export function desktopIdentity(root, profile, executable = process.execPath) {
  const icon = path.join(root, 'assets', 'pi-web.ico');
  return {
    icon,
    details: {
      appId: DESKTOP_APP_ID,
      appIconPath: icon,
      appIconIndex: 0,
      relaunchCommand: `"${executable}" "${path.join(root, 'src', 'desktop')}" "--desktop-profile=${profile}"`,
      relaunchDisplayName: 'Pi Web',
    },
  };
}

export function desktopShortcutOptions(root, profile, executable = process.execPath) {
  const { icon } = desktopIdentity(root, profile, executable);
  return {
    target: executable,
    cwd: root,
    args: `"${path.join(root, 'src', 'desktop')}" "--desktop-profile=${profile}"`,
    description: 'Pi Web',
    icon,
    iconIndex: 0,
    appUserModelId: DESKTOP_APP_ID,
  };
}

export function applyWindowIdentity(window, identity, platform = process.platform) {
  if (platform === 'win32') window.setAppDetails(identity.details);
}

export function loadDesktopIcon(nativeImage, identity) {
  const image = nativeImage.createFromPath(identity.icon);
  if (image.isEmpty()) throw new Error(`Pi Web desktop icon is missing or invalid: ${identity.icon}`);
  return image;
}
