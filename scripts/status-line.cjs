'use strict';
var path = require('path');
var url = require('url');
var launcher = require('./node-launcher.cjs');

var target = path.join(__dirname, '..', 'src', 'hooks', 'status-line.mjs');
launcher.launch(target, 'status-line');
// Synchronous ESM loading avoids the asynchronous loader on each cold start.
if (process.features && process.features.require_module) require(target);
else import(url.pathToFileURL(target).href);
