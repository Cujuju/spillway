#!/bin/sh
set -eu
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
cd "$SRCROOT/../.."
pnpm exec vite build --config mobile/vite.config.ts --outDir "$DERIVED_FILE_DIR/spillway-web"
dest="$TARGET_BUILD_DIR/$UNLOCALIZED_RESOURCES_FOLDER_PATH/Web"
mkdir -p "$dest"
cp mobile/index.html "$DERIVED_FILE_DIR/spillway-web/app.js" "$DERIVED_FILE_DIR/spillway-web/app.css" "$dest/"
cp "$DERIVED_FILE_DIR/spillway-web/npm.LICENSE.md" "$dest/"
cp src/renderer/src/assets/providers/LICENSE "$dest/Provider-icons.LICENSE"
cp "$DERIVED_FILE_DIR/Tailcat.LICENSE.txt" "$dest/"
cp LICENSE "$dest/Spillway.LICENSE"
