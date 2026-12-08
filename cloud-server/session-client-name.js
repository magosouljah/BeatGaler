'use strict';

// Names the browser of a session for its owner ("Chrome on Windows"). Only names built from these two lists
// are stored: never the User-Agent itself.
const BROWSERS = [[/Edg(?:e|A|iOS)?\//, 'Edge'], [/OPR\//, 'Opera'], [/Firefox\/|FxiOS\//, 'Firefox'],
  [/Chrome\/|CriOS\//, 'Chrome'], [/Safari\//, 'Safari']];
const SYSTEMS = [[/Windows/, 'Windows'], [/Android/, 'Android'], [/iPhone|iPad|iPod/, 'iOS'],
  [/Mac OS X|Macintosh/, 'macOS'], [/Linux|CrOS/, 'Linux']];

function sessionClientName(userAgent) {
  const agent = typeof userAgent === 'string' ? userAgent.slice(0, 512) : '';
  const browser = BROWSERS.find(([pattern]) => pattern.test(agent))?.[1];
  if (!browser) return null;
  const system = SYSTEMS.find(([pattern]) => pattern.test(agent))?.[1];
  return system ? `${browser} on ${system}` : browser;
}

module.exports = { sessionClientName };
