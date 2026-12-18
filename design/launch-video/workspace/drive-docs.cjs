const { chromium } = require('playwright');
const docs = {
  'Lease agreement 2026.pdf': ['Residential lease agreement', 'Term: 1 February 2026 – 31 January 2027. Rent payable monthly in advance on the first day of each month.'],
  'Car insurance renewal.pdf': ['Motor insurance — renewal notice', 'Your policy renews on 14 March 2026. Comprehensive cover, no-claims discount 5 years.'],
  'Tax return 2025.pdf': ['Self assessment 2024–25', 'Summary of income, allowances and tax due. Prepared from bank statements and payslips.'],
  'Warranty — laptop.pdf': ['Extended warranty certificate', 'Covers accidental damage and hardware failure until 2028.'],
};
(async () => {
  const b = await chromium.launch({ args: ['--no-sandbox'] }); const p = await b.newPage();
  for (const [name, [title, body]] of Object.entries(docs)) {
    await p.setContent(`<body style="font-family:Georgia;padding:60px"><h1>${title}</h1><p>${body}</p>${'<p>Lorem ipsum dolor sit amet, consectetur adipiscing elit.</p>'.repeat(12)}</body>`);
    await p.pdf({ path: process.argv[2] + '/' + name, format: 'A4' });
  }
  await b.close();
})();
