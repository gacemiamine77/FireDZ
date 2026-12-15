// Permet d'utiliser le paquet partagé ../shared (types, validation, géodésie) sans le dupliquer.
const path = require('path');
const { getDefaultConfig } = require('expo/metro-config');
const config = getDefaultConfig(__dirname);
config.watchFolders = [path.resolve(__dirname, '../shared')];
config.resolver.extraNodeModules = { '@fdz/shared': path.resolve(__dirname, '../shared') };
config.resolver.nodeModulesPaths = [path.resolve(__dirname, 'node_modules')];
module.exports = config;
