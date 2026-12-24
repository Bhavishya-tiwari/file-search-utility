const GROUPS = {
  image: 'jpg jpeg png gif webp heic heif bmp tiff tif svg avif ico psd ai raw cr2 cr3 nef arw dng eps sketch fig',
  video: 'mp4 mov mkv avi webm m4v wmv flv mpg mpeg 3gp mts m2ts',
  audio: 'mp3 wav flac aac m4a ogg opus wma aiff aif mid midi amr',
  sheet: 'xlsx xls xlsm xlsb csv tsv numbers ods',
  pdf: 'pdf',
  doc: 'doc docx pages txt md rtf rtfd odt ppt pptx key odp epub',
  archive: 'zip rar 7z tar gz tgz bz2 xz dmg iso pkg jar war',
  app: 'app',
  code:
    'js mjs cjs ts tsx jsx py java kt go rs c cc cpp h hpp cs rb php swift m sh zsh bash sql json yaml yml toml xml html htm css scss less vue svelte ipynb gradle lock log conf ini env',
};

const KIND_BY_EXT = new Map();
for (const [kind, exts] of Object.entries(GROUPS)) {
  for (const ext of exts.split(' ')) KIND_BY_EXT.set(ext, kind);
}

/**
 * macOS "packages": folders that Finder shows as a single file. They are indexed as
 * one item and never descended into (a Photos library alone holds hundreds of
 * thousands of internal files that nobody searches for by name).
 */
export const PACKAGE_EXTS = new Set(
  'app photoslibrary photolibrary musiclibrary tvlibrary imovielibrary fcpbundle logicx band xcodeproj xcworkspace xcassets playground framework bundle plugin kext pkg mpkg key pages numbers rtfd sparsebundle dsym scptd workflow action download lproj theater aplibrary'.split(
    ' ',
  ),
);

/** Kinds the dashboard treats as "what I am usually looking for". */
export const PRIORITY_KINDS = ['image', 'video', 'audio', 'sheet', 'pdf', 'doc'];

export const ALL_KINDS = [...PRIORITY_KINDS, 'folder', 'archive', 'app', 'code', 'other'];

export function kindOf(ext, isFolder) {
  if (isFolder) return 'folder';
  return KIND_BY_EXT.get(ext) || 'other';
}
