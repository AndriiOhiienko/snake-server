function portalPair({ shape, width, height }) {
  if (shape !== 'portals') return [];
  const y = Math.floor(height / 2);
  return [{ x: 2, y }, { x: width - 3, y: height - 1 - y }];
}

function isPortal(pair, cell) {
  return pair.some(portal => portal.x === cell.x && portal.y === cell.y);
}

function portalExit(pair, cell) {
  const index = pair.findIndex(portal => portal.x === cell.x && portal.y === cell.y);
  return index < 0 ? cell : pair[1 - index];
}

function wrapCell({shape,width,height},cell) {
  return shape==='wrap'?{x:(cell.x+width)%width,y:(cell.y+height)%height}:cell;
}

module.exports = { portalPair, isPortal, portalExit, wrapCell };
