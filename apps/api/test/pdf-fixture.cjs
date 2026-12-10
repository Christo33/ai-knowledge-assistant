function pdfWithPages(pageCount) {
  const pageObjects = Array.from({ length: pageCount }, (_, n) => n + 5);
  const stream = 'BT /F1 12 Tf 72 720 Td (P04 PDF fixture) Tj ET\n';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /MediaBox [0 0 612 792] /Kids [' +
      pageObjects.map((n) => n + ' 0 R').join(' ') +
      '] /Count ' +
      pageCount +
      ' >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Length ' + stream.length + ' >>\nstream\n' + stream + 'endstream',
    ...pageObjects.map(
      () =>
        '<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /Font << /F1 3 0 R >> >> >>',
    ),
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = Buffer.byteLength(pdf);
    pdf += index + 1 + ' 0 obj\n' + object + '\nendobj\n';
    return offset;
  });
  const xref = Buffer.byteLength(pdf);
  pdf += 'xref\n0 ' + (offsets.length + 1) + '\n0000000000 65535 f \n';
  pdf += offsets
    .map((offset) => String(offset).padStart(10, '0') + ' 00000 n \n')
    .join('');
  pdf +=
    'trailer\n<< /Size ' +
    (offsets.length + 1) +
    ' /Root 1 0 R >>\nstartxref\n' +
    xref +
    '\n%%EOF\n';
  return Buffer.from(pdf);
}

module.exports = { pdfWithPages };
