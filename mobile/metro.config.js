// Workaround for an upstream packaging quirk (reproduced against the official
// Expo SDK 52 blank template, which has exactly this project's dependency
// set): npm nests expo-asset under node_modules/expo, where @expo/metro-config
// cannot resolve it from the project root, and every `expo export` fails with
// "The required package `expo-asset` cannot be found". Hoisting a symlink to
// the copy expo already ships (no new package is installed) before the
// default config resolves the metro asset plugin.
const fs = require('node:fs');
const path = require('node:path');

const target = path.join(__dirname, 'node_modules', 'expo', 'node_modules', 'expo-asset');
const link = path.join(__dirname, 'node_modules', 'expo-asset');
if (fs.existsSync(target) && !fs.existsSync(link)) {
  fs.symlinkSync(path.relative(path.dirname(link), target), link, 'dir');
}

const { getDefaultConfig } = require('expo/metro-config');
module.exports = getDefaultConfig(__dirname);
