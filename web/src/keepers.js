// Decides which copies of a photo stay and which go to the trash.
// group: {files, furthestDistance}; overrides: file ID → true (trash) / false (keep), set by clicks;
// rules: {strategy, neverKeep, thumbOnly, auto}, where auto says per kind whether copies are marked by themselves.

const CLOSE = 0.001,
  SIMILAR = 0.02; // same limits as Ente on Android

export function kindOf(group) {
  if (group.furthestDistance <= CLOSE) return "close";
  return group.furthestDistance <= SIMILAR ? "similar" : "related";
}

const albumNames = (text) =>
  text
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);
export function isSmallCopy(file, rules) {
  const names = albumNames(rules.neverKeep);
  return file.albums.some((album) => names.includes(album.trim().toLowerCase()));
}
// Some, but not all, copies are in an album that is never kept.
export function hasSmallCopy(group, rules) {
  const count = group.files.filter((file) => isSmallCopy(file, rules)).length;
  return count > 0 && count < group.files.length;
}
export const isDeletable = (file, rules) => !rules.thumbOnly || isSmallCopy(file, rules);

const BETTER = {
  largest: (a, b) => a.size > b.size,
  smallest: (a, b) => a.size < b.size,
  oldestUpload: (a, b) => a.id < b.id,
  newestUpload: (a, b) => a.id > b.id,
};
export function keeperOf(files, rules) {
  const strategy = rules.strategy || "largest";
  let pool = files.filter((file) => !isSmallCopy(file, rules));
  if (!pool.length) pool = files;
  if (strategy === "largest" || strategy === "smallest") {
    const known = pool.filter((file) => file.size > 0);
    if (known.length) pool = known;
  }
  return pool.reduce((best, file) => (BETTER[strategy](file, best) ? file : best));
}

// Photos of a group that go to the trash. At least one always stays.
export function trashOf(group, rules, overrides) {
  const keeper = keeperOf(group.files, rules);
  const markedByItself = rules.strategy && rules.auto[kindOf(group)];
  const trash = group.files.filter((file) => {
    if (!isDeletable(file, rules)) return false;
    if (overrides.has(file.id)) return overrides.get(file.id);
    if (!markedByItself || file.favorite) return false;
    return rules.thumbOnly ? hasSmallCopy(group, rules) : file !== keeper;
  });
  return trash.length === group.files.length ? trash.filter((file) => file !== keeper) : trash;
}

// A click on a photo: marks it for the trash or takes the mark away. Pins the whole group, so a later
// change of options doesn't move what was decided here. Returns true if the click would have left
// nothing and another photo was kept instead (with two photos, a click swaps them).
export function toggle(group, file, rules, overrides) {
  const trash = trashOf(group, rules, overrides);
  for (const other of group.files) overrides.set(other.id, trash.includes(other));
  overrides.set(file.id, !trash.includes(file));
  if (!group.files.every((other) => overrides.get(other.id))) return false;
  const instead = keeperOf(
    group.files.filter((other) => other !== file),
    rules,
  );
  overrides.set(instead.id, false);
  return true;
}
