// One grayscale pixel, shared by offline attachment, transport and sticker tests.
export const pixelPng = Buffer.from([
  '89504e470d0a1a0a', // PNG signature
  '0000000d4948445200000001000000010804000000b51c0c02', // IHDR
  '0000000b4944415478da6364f80f00010501012718e366', // IDAT
  '0000000049454e44ae426082', // IEND
].join(''), 'hex');
