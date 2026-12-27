function primaryExtension(target) {
  const extension = { windows: ".exe", darwin: ".zip", linux: ".AppImage" }[target.split("-")[0]];
  if (!extension) throw new Error("invalid Desktop target");
  return extension;
}

// This pair is Update Server's completion marker. Check it before uploading
// anything so a packager that returned zero with missing files fails locally.
export function checkDesktopPackages(target, names, version) {
  const extension = primaryExtension(target);
  const packages = names.filter(name => !version || name.startsWith(`MyBuddy-${version}-`));
  const primary = packages.find(name => name.endsWith(extension));
  if (!primary || !names.includes(`${primary}.blockmap`)) {
    throw new Error(`missing Desktop ${extension} package or matching blockmap for ${target}`);
  }
  if (target.startsWith("windows-") && packages.some(name => name.endsWith(".zip") && !names.includes(`${name}.blockmap`))) {
    throw new Error(`missing Desktop ZIP blockmap for ${target}`);
  }
}

export function orderDesktopUploads(target, files) {
  const primary = primaryExtension(target);
  // Finish all auxiliary files (including the Windows ZIP) before the primary
  // package, then upload its blockmap last.
  const rank = file => {
    if (file.endsWith(`${primary}.blockmap`)) return 3;
    if (file.endsWith(primary)) return 2;
    return file.endsWith(".blockmap") ? 1 : 0;
  };
  return files.sort((a, b) => rank(a) - rank(b));
}
