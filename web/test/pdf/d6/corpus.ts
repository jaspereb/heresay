// The D6 corpus: invented documents printed to PDF by Chrome, each with phrases an agent might quote.
// In a page's HTML, [[…]] marks a quote. The runner measures each quote's true rectangles in Chrome's print layout,
// removes the marks (they are plain spans, so the layout doesn't change), and prints the PDF.
// Every name, place, number and sentence here is made up.

export interface DocSpec {
  name: string;
  /** What the document tests, for the report. */
  what: string;
  /** Page size, CSS lengths. */
  size: [string, string];
  css: string;
  /** Each page's inner HTML. */
  pages: string[];
}

/** The document as one HTML file, quotes wrapped in <span class="q">. */
export function toHtml(d: DocSpec): string {
  const [w, h] = d.size;
  const pages = d.pages.map(p => `<section class="page">${p.replaceAll('[[', '<span class="q">').replaceAll(']]', '</span>')}</section>`);
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>${d.name}</title><style>
@page { size: ${w} ${h}; margin: 0; }
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: #fff; color: #111; }
.page { width: ${w}; height: ${h}; padding: 18mm 20mm; overflow: hidden; position: relative; break-after: page; break-inside: avoid; }
.page:last-child { break-after: auto; }
${d.css}
</style></head><body>${pages.join('\n')}</body></html>`;
}

const A4: [string, string] = ['210mm', '297mm'];
const LETTER: [string, string] = ['8.5in', '11in'];
const A4_LANDSCAPE: [string, string] = ['297mm', '210mm'];

// ------------------------------------------------------------------------------------------------ the documents

const letter: DocSpec = {
  name: 'letter',
  what: 'one-page letter, serif, ragged right',
  size: LETTER,
  css: `body { font: 12pt/1.5 Georgia, serif; } p { margin: 0 0 10pt; } .addr { margin-bottom: 18pt; }`,
  pages: [`
<div class="addr">Teal Valley Cycling Club<br>14 Ferrier Road<br>Ashcombe</div>
<p>3 February 2027</p>
<p>Dear members of the grants panel,</p>
<p>Thank you for [[the chance to apply]] to the Open Roads programme. Our club has run [[free repair mornings every second Saturday]] since 2021, and last year we fixed 1,140 bicycles for people who could not otherwise afford a mechanic.</p>
<p>We are asking for [[£18,500 over two years]]. Most of it would pay for a covered workshop at the community centre, so that [[repair mornings can carry on through the winter]]. At the moment we work in the car park, and rain cancelled eleven sessions between November and March.</p>
<p>The rest would buy tools and spare parts. We keep a careful record of every repair, and [[the most common jobs are brakes, chains and punctures]]. A full list of costs is attached.</p>
<p>Our volunteers come from every part of the valley. [[Nine of the twenty-six are under eighteen]], and three of them now lead sessions on their own. We would like to train six more young people as leaders in the first year.</p>
<p>If the grant is approved, [[the workshop would open in September 2027]]. We would report to you after each term with the number of repairs, the hours given by volunteers and [[what people told us about the service]].</p>
<p>Please call me on any weekday evening if you have questions. [[We would be glad to show you a repair morning]] whenever it suits you.</p>
<p>Yours sincerely,</p>
<p>Robin Hale<br>[[Secretary, Teal Valley Cycling Club]]</p>
`],
};

const twoColumn: DocSpec = {
  name: 'two-column',
  what: 'newsletter in two justified columns, two pages',
  size: A4,
  css: `body { font: 10pt/1.42 "Helvetica Neue", Helvetica, sans-serif; } h1 { font-size: 20pt; margin: 0 0 4mm; }
.cols { columns: 2; column-gap: 9mm; text-align: justify; } p { margin: 0 0 7pt; } h2 { font-size: 12pt; margin: 6pt 0 3pt; break-after: avoid; }`,
  pages: [`
<h1>The Harrow Lane Library Newsletter</h1>
<div class="cols">
<h2>A busy autumn</h2>
<p>The reading room was full almost every afternoon this autumn. [[Visits rose by a fifth compared with last year]], and the homework club had a waiting list for the first time since it began. We thank everyone who gave up an evening to help.</p>
<p>The new opening hours start on the first Monday of next month. [[The library will stay open until eight on Tuesdays and Thursdays]], and the Saturday session moves to the morning so that it no longer clashes with the market.</p>
<h2>Books on the move</h2>
<p>The mobile library now stops at four villages instead of two. [[Drivers report that the Brookfield stop is the busiest]], with as many as forty borrowers on a dry day. The van carries about six hundred books and a small shelf of large-print titles.</p>
<p>From January, borrowers can ask the driver to bring a particular book on the next visit. [[Requests must reach the library by noon on the Friday before]], so that staff have time to find the book and add it to the van.</p>
<h2>Repairs to the roof</h2>
<p>Work on the roof begins after the winter holiday and should take about six weeks. During that time [[the upstairs study room will be closed]], but the children's corner and the computers downstairs will stay open as usual. The builders will start early and finish by three each day to keep the noise away from the after-school sessions.</p>
<p>The cost of the repair is shared between the parish council and the friends of the library, who raised most of their part at the summer fair. [[The cake stall alone made three hundred and twelve pounds]], which may be a record.</p>
<h2>Volunteers wanted</h2>
<p>We are looking for people to help with the digital drop-in on Wednesday mornings. You do not need to be an expert. [[Most questions are about email, photos and online forms]], and a little patience goes a long way. Training is given, and the tea is free.</p>
<p>We also need two more drivers for the mobile library. Drivers must hold a full licence and be happy to lift boxes of books. [[Each round takes about three hours]], including stops, and drivers can choose one round a fortnight or more.</p>
</div>`, `
<div class="cols">
<h2>Local history evening</h2>
<p>On the last Thursday of the month the local history group will show photographs of the high street from the nineteen-fifties. [[Many of the shops in the pictures are still trading today]], although some have changed their names more than once. Bring your own memories and photographs if you have them.</p>
<p>The group is also collecting recordings of older residents talking about the mill. [[Eighteen interviews have been recorded so far]], and the group hopes to place copies in the library by the spring. Anyone who worked at the mill, or whose family did, is welcome to take part.</p>
<h2>Summer reading challenge</h2>
<p>More than two hundred children took part in the summer reading challenge. [[The youngest reader was four and the oldest was eleven]], and between them they read over one thousand eight hundred books. Every child who finished received a certificate and a medal at the September assembly.</p>
<p>The theme for next year will be announced in May. Schools that would like a visit from the library team should get in touch before the end of March, because [[the diary fills up quickly in the summer term]].</p>
<h2>Thank you</h2>
<p>The library depends on the kindness of its friends. Every donation, however small, helps us to buy new books and keep the building warm. [[Last year the friends gave the library just over four thousand pounds]], and many more hours of their time.</p>
<p>If you would like to join the friends, pick up a form at the counter or ask any member of staff. Membership costs five pounds a year, and [[members receive this newsletter by post]] if they wish.</p>
<p>The next newsletter will be published in the spring. Articles and photographs are always welcome; please leave them at the counter in an envelope marked for the editor. [[We read everything, even if we cannot print it all.]]</p>
</div>`],
};

const tables: DocSpec = {
  name: 'tables',
  what: 'budget and timetable tables with numbers and wrapped cells',
  size: A4,
  css: `body { font: 10.5pt/1.4 Helvetica, Arial, sans-serif; } h1 { font-size: 16pt; margin: 0 0 4mm; } h2 { font-size: 12pt; margin: 8mm 0 3mm; }
table { border-collapse: collapse; width: 100%; } th, td { border: 0.6pt solid #888; padding: 3pt 5pt; vertical-align: top; text-align: left; }
td.n { text-align: right; } th { background: #eee; } p { margin: 0 0 6pt; }`,
  pages: [`
<h1>Kestrel Fields Community Garden: costs and plan</h1>
<p>The table below shows the costs for the first year. All amounts include tax.</p>
<table>
<tr><th>Item</th><th>Supplier</th><th>Quantity</th><th>Cost</th></tr>
<tr><td>[[Raised beds, larch]]</td><td>Northmoor Timber</td><td class="n">24</td><td class="n">[[£3,840]]</td></tr>
<tr><td>Topsoil and compost</td><td>Greenway Supplies</td><td class="n">[[18 tonnes]]</td><td class="n">£1,260</td></tr>
<tr><td>Water butts with stands</td><td>Greenway Supplies</td><td class="n">8</td><td class="n">£520</td></tr>
<tr><td>[[Tool shed, 3 m by 2 m]]</td><td>Ashcombe Sheds</td><td class="n">1</td><td class="n">£1,975</td></tr>
<tr><td>Accessible path, compacted gravel</td><td>[[Ridgeway Groundworks]]</td><td class="n">60 m</td><td class="n">£4,200</td></tr>
<tr><td>Seeds and seedlings</td><td>Various</td><td class="n">—</td><td class="n">£640</td></tr>
<tr><td>Public liability insurance</td><td>Hearth Mutual</td><td class="n">1 year</td><td class="n">[[£385]]</td></tr>
<tr><th colspan="3">[[Total for the first year]]</th><th class="n">£12,820</th></tr>
</table>
<h2>Timetable</h2>
<table>
<tr><th style="width:22%">When</th><th>What happens</th><th style="width:24%">Who</th></tr>
<tr><td>[[March 2027]]</td><td>Clear the site, mark out the beds and lay the path. [[The path must be finished before the beds go in]], because the delivery lorry needs firm ground.</td><td>Volunteers with Ridgeway Groundworks</td></tr>
<tr><td>April 2027</td><td>Build the beds, fill them with soil and compost, and put up the shed.</td><td>[[Volunteers on two weekends]]</td></tr>
<tr><td>May 2027</td><td>Plant the first crops. [[Each family gets half a bed for the season]], and two beds are kept for the school.</td><td>Families and the primary school</td></tr>
<tr><td>June to September 2027</td><td>Weekly watering rota, monthly work mornings and the harvest supper at the end of September.</td><td>[[Everyone who holds a bed]]</td></tr>
</table>
<p style="margin-top:6mm">[[Questions about the plan]] can be sent to the garden committee at any time.</p>
`],
};

const ligatures: DocSpec = {
  name: 'ligatures',
  what: 'serif text set with common and discretionary ligatures (fi, fl, ff, ffi, ffl, st, ct)',
  size: A4,
  css: `body { font: 12.5pt/1.5 "Hoefler Text", Baskerville, serif; font-variant-ligatures: common-ligatures discretionary-ligatures; }
h1 { font-size: 19pt; margin: 0 0 6mm; font-weight: normal; } p { margin: 0 0 9pt; text-align: justify; }`,
  pages: [`
<h1>Report of the Office Refurbishment Committee</h1>
<p>The committee met five times between October and February. [[The first finding was that the office is too small]] for the staff who now use it, and that the flat roof leaks above the filing room. [[Officials from the fire service]] inspected the building in November and asked for a second exit.</p>
<p>We considered three options. [[The first was to refit the existing office]] with shelving and fluorescent lights replaced by efficient panels. [[The second was to rent the floor above the florist]], which is affordable but has no lift. The third was to build a small extension at the back, where the old coffee shed stands.</p>
<p>After a difficult discussion, the committee favoured [[the official offer from the landlord]], who will fit a lift and reduce the rent for the first three years. [[This option offers the most flexibility]] if staff numbers change, and the landlord has agreed to fix the roof before we move.</p>
<p>The staff survey was clear. [[Fifty-five staff filled in the form]], and most asked for better airflow, quieter meeting rooms and a proper kitchen. A few raised the shuffle of chairs between the two offices, which wastes a surprising amount of time each week.</p>
<p>The finance officer confirmed that [[the cost fits within the existing budget]], provided the old office is let to another tenant from the first of July. Two local firms have already shown an interest. [[The affiliated charity on the ground floor]] would also like more space.</p>
<p>[[We therefore recommend the first floor offer]], with the move to take place over the Easter break so that the office is closed for as few days as possible. A fuller plan, with the fitting-out schedule and the stuff each team must pack, will follow in March.</p>
<p>Finally, the committee thanks [[the staff who answered questions so frankly]], and the landlord's agent for his patience during the many site visits. Our last act was to choose the colour of the new carpet, [[a task that proved harder than expected]].</p>
`],
};

const hyphenation: DocSpec = {
  name: 'hyphenation',
  what: 'narrow justified column with automatic hyphenation',
  size: A4,
  css: `body { font: 11.5pt/1.45 Georgia, serif; } .col { width: 62mm; text-align: justify; hyphens: auto; -webkit-hyphens: auto; }
h1 { font-size: 16pt; margin: 0 0 5mm; } p { margin: 0 0 8pt; }`,
  pages: [`
<h1>Notes from the Watershed Restoration Programme</h1>
<div class="col">
<p>The programme's [[environmental responsibilities]] grew considerably during its second year. [[Representatives from neighbouring municipalities]] joined the steering group, and the hydrological survey was extended downstream to the estuary.</p>
<p>Several [[characteristically waterlogged meadows]] were replanted with native grasses. The [[experimental reintroduction of beavers]] upstream has, so far, produced encouraging results: dams have slowed the flow after heavy rainfall, and [[sediment accumulation downstream]] has measurably decreased.</p>
<p>Volunteers carried out [[approximately fourteen hundred hours]] of fieldwork, including [[macroinvertebrate sampling]] at twelve monitoring stations. Their enthusiasm compensated for the unpredictability of the weather, which interrupted more than a third of the planned visits.</p>
<p>The [[communications subcommittee]] published monthly bulletins and organised guided walks for schools. Feedback from teachers was overwhelmingly positive, and [[participation in the walks doubled]] between the spring and autumn terms.</p>
<p>Looking ahead, the programme's [[organisational sustainability]] depends on securing longer-term funding. [[Conversations with philanthropic foundations]] are continuing, and a decision is expected before the summer.</p>
</div>
`],
};

const footnotes: DocSpec = {
  name: 'footnotes',
  what: 'body text with superscript markers and small footnotes at the foot of each page',
  size: A4,
  css: `body { font: 11pt/1.5 "Times New Roman", Times, serif; } h1 { font-size: 17pt; margin: 0 0 5mm; } p { margin: 0 0 8pt; text-align: justify; }
sup { font-size: 7pt; line-height: 0; } .notes { position: absolute; left: 20mm; right: 20mm; bottom: 16mm; border-top: 0.5pt solid #555; padding-top: 3mm; font-size: 8.5pt; line-height: 1.35; }
.notes p { margin: 0 0 3pt; text-align: left; }`,
  pages: [`
<h1>The Old Pumping Station: a short history</h1>
<p>The pumping station at Wendle Cross was built in 1888 to supply clean water to the growing town.<sup>1</sup> [[Its two beam engines ran without a break]] until the electric pumps arrived in 1951, and [[the building was listed in 1974]] after a campaign by local residents.<sup>2</sup></p>
<p>The engines were made in Leeds and brought to the site by canal. [[Each engine weighed about forty tonnes]], and the cylinders had to be lowered through a hole in the roof that was later bricked up. [[The chimney is thirty-eight metres tall]] and can be seen from most of the town.</p>
<p>Records kept by the engineers survive for most years.<sup>3</sup> They show that [[the station pumped about two million gallons a day]] in the dry summer of 1921, close to its full capacity. In that year the engineers worked twelve-hour shifts for eleven weeks.</p>
<p>After the station closed, the engine house was used as a store by the water company. [[A trust was formed in 1986]] to restore the engines, and the first open day was held in 1993.<sup>4</sup> Since then the trust has raised more than half a million pounds.</p>
<div class="notes">
<p>1. [[The town's population doubled between 1871 and 1891]], according to the census returns held at the county archive.</p>
<p>2. The campaign was led by the Wendle Cross Society, whose newsletters from the period are kept in the library.</p>
<p>3. [[The log books for 1903 to 1907 are missing]]; they are thought to have been lost in a flood.</p>
<p>4. Open days are now held on the second Sunday of each month from April to October.</p>
</div>`, `
<p>The restoration took twelve years. [[The boilers were the hardest part]], because the original drawings had been lost and the volunteers had to measure every plate by hand.<sup>5</sup> The first engine moved under steam again in 2005, watched by a crowd of several hundred.</p>
<p>Today the station is run entirely by volunteers. [[About forty people help on a regular basis]], and the youngest is fifteen. School groups visit throughout the year, and [[the education room was opened in 2019]] with help from a national grant.<sup>6</sup></p>
<p>The trust's next project is to repair the chimney, which has lost some of its upper courses. A survey in 2026 found that [[the top six metres need rebuilding]], at an estimated cost of £240,000.<sup>7</sup> An appeal will be launched in the spring.</p>
<div class="notes">
<p>5. The measurements are kept in eleven notebooks, now scanned and available on request.</p>
<p>6. [[The grant paid for the room's heating and lighting]], and for a set of models of the engines.</p>
<p>7. The survey was carried out by a firm of structural engineers at no charge to the trust.</p>
</div>`],
};

const cjk: DocSpec = {
  name: 'cjk',
  what: 'one page of Chinese and Japanese, horizontal text',
  size: A4,
  css: `body { font: 12pt/1.8 "PingFang SC", "Hiragino Sans GB", sans-serif; } h1 { font-size: 18pt; margin: 0 0 5mm; } p { margin: 0 0 9pt; }
.ja { font-family: "Hiragino Sans", "Hiragino Kaku Gothic ProN", sans-serif; }`,
  pages: [`
<h1 lang="zh">青石镇社区图书馆年度报告</h1>
<p lang="zh">本年度，图书馆共举办了[[四十二场读书会]]，参加人数比去年增加了三分之一。[[新的儿童阅览室将于二〇二七年三月开放]]，届时开放时间也将延长到晚上九点。</p>
<p lang="zh">志愿者每周六上午整理书架，并[[为附近的老人朗读报纸]]。由于屋顶漏水，[[二楼的自习室暂时关闭]]，维修工程预计需要六个星期。</p>
<p lang="zh">明年我们计划购买三百本新书，[[其中一半是儿童绘本]]。本项目的预算为[[人民币八万五千元]]，大部分来自镇政府的拨款。</p>
<p lang="zh">读者可以通过[[Wi-Fi 网络在馆内上网]]，密码张贴在服务台旁边。如有问题，请联系图书馆工作人员。</p>
<h1 class="ja" lang="ja">桜川町市民農園のお知らせ</h1>
<p class="ja" lang="ja">今年も[[三十世帯が野菜を育てました]]。秋の収穫祭は[[十月十二日に開催されます]]。雨の場合は翌週の日曜日に延期します。</p>
<p class="ja" lang="ja">水やり当番の表は事務所の掲示板にあります。[[新しい物置の工事は来月から始まる予定です]]。工事の間は、道具を集会所に置いてください。</p>
<p class="ja" lang="ja">来年度の区画の申し込みは二月末までです。[[一区画の使用料は年間六千円です]]。</p>
`],
};

const listsHeadings: DocSpec = {
  name: 'lists-headings',
  what: 'headings of several sizes, numbered and nested bulleted lists',
  size: A4,
  css: `body { font: 11pt/1.45 "Avenir Next", Avenir, sans-serif; } h1 { font-size: 22pt; margin: 0 0 3mm; } h2 { font-size: 14pt; margin: 6mm 0 2mm; }
h3 { font-size: 11.5pt; margin: 4mm 0 1mm; } ol, ul { margin: 0 0 4pt; padding-left: 7mm; } li { margin: 0 0 2pt; } p { margin: 0 0 6pt; }`,
  pages: [`
<h1>[[Volunteer Handbook]]</h1>
<p>Lark Hill Food Bank, edition 4</p>
<h2>1. [[Before your first shift]]</h2>
<ol>
<li>[[Read the safety notes on page 3]] and sign the form at the front desk.</li>
<li>Bring closed shoes. [[Sandals are not allowed in the warehouse]].</li>
<li>Tell the shift leader about any allergies.</li>
</ol>
<h2>2. During a shift</h2>
<h3>In the warehouse</h3>
<ul>
<li>Check dates on every tin and packet.
  <ul><li>[[Anything past its best-before date goes in the grey crate]].</li><li>Anything past its use-by date is thrown away.</li></ul></li>
<li>[[Heavy boxes are lifted by two people]], never one.</li>
<li>Keep the fire door clear at all times.</li>
</ul>
<h3>At the front desk</h3>
<ul>
<li>Greet each visitor and [[offer a hot drink while they wait]].</li>
<li>Ask for the referral slip, but never ask why someone needs help.</li>
<li>[[Each parcel is packed for three days]] of meals.</li>
</ul>
<h2>3. [[After your shift]]</h2>
<ol>
<li>Sign out in the book by the door.</li>
<li>[[Leave the kitchen as you would like to find it]].</li>
<li>Tell the shift leader if anything was damaged or ran out.</li>
</ol>
<h2>4. Contacts</h2>
<p>The coordinator works [[Monday to Thursday, nine to three]]. Outside those hours, call the duty phone.</p>
`],
};

const mixedStyles: DocSpec = {
  name: 'mixed-styles',
  what: 'bold, italic, monospace, small caps, sub- and superscripts in running text',
  size: A4,
  css: `body { font: 11pt/1.5 "Helvetica Neue", sans-serif; } h1 { font-size: 17pt; margin: 0 0 5mm; } p { margin: 0 0 8pt; }
code { font: 9.5pt Menlo, monospace; background: #f3f3f3; padding: 0 2pt; } .sc { font-variant: small-caps; letter-spacing: 0.04em; }`,
  pages: [`
<h1>Setting up the sensor kit</h1>
<p>Each kit measures temperature, humidity and CO<sub>2</sub> in a classroom. [[The sensor reports every <strong>five minutes</strong>]] and keeps a week of readings if the network is down.</p>
<p>To begin, [[run <code>kit-setup --room 12</code> on the school laptop]], then hold the button on the back until the light turns blue. [[The light turns <em>green</em> when the kit is connected]]. If it stays blue for more than a minute, restart the kit.</p>
<p>Readings above [[1,500 ppm of CO<sub>2</sub>]] mean the room needs fresh air. The kit shows an amber light at that level and [[a red light above 2,000 ppm]]. Teachers told us that [[the amber light is <em>usually enough</em> to remind them]] to open a window.</p>
<p>The kit runs on [[two AA batteries for about nine months]]. Replace both at the same time. Rechargeable batteries work, but the readings may stop a few weeks earlier.</p>
<p>The data are stored on the <span class="sc">school data service</span>, which is run by the county. [[Only staff with a <span class="sc">county</span> login can see them]], and readings older than two years are deleted.</p>
<p>The kit was designed for rooms up to 80 m<sup>2</sup>. [[In larger halls, use two kits]] placed at opposite ends, and set the second one with <code>kit-setup --room 12b</code>.</p>
<p><strong>Important:</strong> [[do not place the kit next to a radiator]] or in direct sunlight, as the readings will be too high. <em>[[A shelf at head height away from the door is best.]]</em></p>
`],
};

const duplicates: DocSpec = {
  name: 'duplicates',
  what: 'phrases that appear several times on the page; the note\'s nearby text must pick the right one',
  size: A4,
  css: `body { font: 11pt/1.5 Georgia, serif; } h1 { font-size: 16pt; margin: 0 0 5mm; } h2 { font-size: 12pt; margin: 5mm 0 2mm; } p { margin: 0 0 7pt; }`,
  pages: [`
<h1>Complaints procedure</h1>
<h2>Making a complaint</h2>
<p>A complaint can be made in person, by letter or by phone. The committee will acknowledge it within 5 working days and will reply in full within 30 days. If the complaint is about a member of the committee, that member will not take part.</p>
<p>If you are not happy with the reply, you can ask for a review. [[The committee will acknowledge it within 5 working days]] and will appoint two people who were not involved to carry out the review.</p>
<h2>Reviews</h2>
<p>The reviewers will look at all the papers and may speak to you. [[They will reply in full within 30 days]], or within 45 days if the matter is complex. They will reply in full to every point you raise.</p>
<p>The reviewers' decision is final. However, [[you may ask the regulator to look at your complaint]] if you think the procedure was not followed. You may ask the regulator to look at your complaint at any stage, but it will usually ask whether you have been through this procedure first.</p>
<h2>Records</h2>
<p>The secretary keeps a record of every complaint. The record is kept for six years. [[The record is kept for six years]] even if the complaint is withdrawn, and then destroyed.</p>
<p>Each year the committee reports the number of complaints to the members. The report does not name anyone. [[The report does not name anyone]], and no complaint will be described in a way that could identify the person who made it.</p>
<h2>Help</h2>
<p>If you need help to make a complaint, ask any member of staff. [[Any member of staff]] can take a complaint and pass it to the secretary on the same day. Staff will help you whether or not they are the subject of the complaint.</p>
`],
};

const punctuation: DocSpec = {
  name: 'punctuation',
  what: 'curly quotes, dashes, ellipses, accents, currency, percentages and web addresses',
  size: A4,
  css: `body { font: 11.5pt/1.5 "Iowan Old Style", Georgia, serif; } h1 { font-size: 17pt; margin: 0 0 5mm; } p { margin: 0 0 8pt; }`,
  pages: [`
<h1>Café Mirabelle — minutes of the co-operative meeting</h1>
<p>Present: Zoë Marchetti (chair), Søren Albrecht, Inés Duarte, François Okafor and Małgorzata Wilk.</p>
<p>The chair opened by saying [[“this has been our best year yet”]], and thanked the kitchen team. Sales rose by [[12.5% to €148,300]], although costs rose too — mostly energy.</p>
<p>Søren presented the accounts. [[The café’s surplus was €9,870]] after wages; he proposed that half go to the repair fund and half to members. Inés asked whether the coffee machine — now eleven years old — [[could last another winter…]] Nobody was sure.</p>
<p>François reported on the website. [[Orders through www.cafe-mirabelle.example rose]] after the menu was updated in May; about [[one in five orders now arrives online]]. He asked members to check the page “Allergens &amp; ingredients” before the next print run.</p>
<p>Małgorzata raised the question of opening on Sundays. [[Opinions were split: 3 for, 2 against]]. The decision was postponed until the September meeting, when the rota for 2027–28 will be agreed.</p>
<p>Any other business: [[Zoë’s “thank-you” lunch]] for the volunteers will take place on 14 June (12:30–15:00). The meeting closed at 21:05.</p>
`],
};

const slides: DocSpec = {
  name: 'slides-landscape',
  what: 'landscape slide pages with large centred type and text in coloured boxes',
  size: A4_LANDSCAPE,
  css: `body { font: 20pt/1.3 "Avenir Next", sans-serif; } .page { padding: 16mm 22mm; } h1 { font-size: 34pt; margin: 18mm 0 8mm; text-align: center; }
.sub { text-align: center; font-size: 18pt; color: #444; } ul { font-size: 19pt; } li { margin: 0 0 6pt; }
.box { background: #1f4e79; color: #fff; padding: 8mm 10mm; border-radius: 4mm; margin-top: 8mm; font-size: 22pt; }`,
  pages: [`
<h1>[[The Riverside Walkway Project]]</h1>
<p class="sub">[[Progress report to the town council]], spring 2027</p>`, `
<h2 style="font-size:26pt">What we have done</h2>
<ul>
<li>[[Cleared 1.8 km of overgrown path]]</li>
<li>Built three new footbridges</li>
<li>[[Planted 600 native trees]] with local schools</li>
</ul>
<div class="box">[[The walkway is now open from the mill to the weir]]</div>`, `
<h2 style="font-size:26pt">What comes next</h2>
<ul>
<li>[[Lighting for the stretch under the railway]]</li>
<li>A ramp at the north entrance</li>
<li>Benches every 400 m</li>
</ul>
<div class="box" style="background:#7a2e1f">[[We need £64,000 to finish the work]]</div>
<p class="sub" style="margin-top:10mm">[[Thank you for your support]]</p>`],
};

const smallPrint: DocSpec = {
  name: 'small-print',
  what: 'dense 7pt terms and conditions with tight line spacing',
  size: A4,
  css: `body { font: 7pt/1.22 Helvetica, sans-serif; } h1 { font-size: 11pt; margin: 0 0 3mm; } p { margin: 0 0 3.5pt; text-align: justify; }
.cols { columns: 3; column-gap: 5mm; }`,
  pages: [`
<h1>Hire terms for the Brindle Hall community room</h1>
<div class="cols">
<p><b>1. Bookings.</b> A booking is confirmed when the hall secretary has received the signed form and the deposit. [[The deposit is twenty-five per cent of the hire fee]] and is not refunded if the booking is cancelled less than fourteen days before the date.</p>
<p><b>2. Payment.</b> The rest of the fee must be paid seven days before the hire. Regular hirers may pay monthly in arrears by agreement with the treasurer.</p>
<p><b>3. Times.</b> The hire period includes the time needed to set up and clear away. [[Hirers must leave the building by 11 pm]] on any day, and music must stop at 10.30 pm.</p>
<p><b>4. Numbers.</b> No more than 120 people may be in the room at any time, or 80 if tables are laid for a meal. The hirer is responsible for keeping count.</p>
<p><b>5. Safety.</b> The hirer must know where the fire exits, extinguishers and first-aid box are kept. [[Fire exits must not be locked or blocked]] while the building is in use.</p>
<p><b>6. Damage.</b> The hirer pays for any damage to the building or its contents during the hire. Damage must be reported to the caretaker before leaving.</p>
<p><b>7. Alcohol.</b> Alcohol may only be sold under a temporary event notice obtained by the hirer. [[A copy of the notice must be given to the secretary]] at least ten days before the event.</p>
<p><b>8. Decorations.</b> Nothing may be fixed to the walls except with the putty supplied. Candles and other naked flames are not allowed.</p>
<p><b>9. Children.</b> Events for children must have at least one adult for every ten children. [[The hirer must have a safeguarding policy]] and show it to the secretary on request.</p>
<p><b>10. Noise.</b> The hall is in a residential street. Hirers must keep doors and windows closed when music is playing and [[ask guests to leave quietly]].</p>
<p><b>11. Rubbish.</b> All rubbish must be taken away by the hirer. Recycling may be left in the blue bins by the back door.</p>
<p><b>12. Kitchen.</b> The kitchen may be used by arrangement. Food must be prepared in line with the hygiene notice on the kitchen door. [[The cooker must be switched off at the wall]] after use.</p>
<p><b>13. Insurance.</b> The hall's insurance does not cover the hirer's own equipment. Hirers of bouncy castles and similar items must show the supplier's insurance certificate.</p>
<p><b>14. Cancellation by the hall.</b> The committee may cancel a booking if the hall is needed for an election or an emergency. [[The full fee and deposit will then be refunded]].</p>
<p><b>15. Complaints.</b> Complaints about the hall should be made in writing to the secretary, who will reply within fourteen days.</p>
<p><b>16. Changes.</b> These terms may be changed by the committee at any time. [[The terms in force on the date of the booking apply]].</p>
</div>`],
};

// ------------------------------------------------------------------------------------------------ 200 pages

/** A small seeded random number generator, so the long document is the same every time. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PLACES = ['Ashcombe', 'Brookfield', 'Wendle Cross', 'Harrow Lane', 'Kestrel Fields', 'Lark Hill', 'Teal Valley', 'Brindle', 'Northmoor', 'Greyford', 'Pellbury', 'Oxley Green'];
const THINGS = ['the footpath', 'the library roof', 'the bus shelter', 'the play area', 'the allotments', 'the car park', 'the village hall', 'the cycle lane', 'the pond', 'the bridge', 'the market square', 'the sports pitch'];
const GROUPS = ['the parish council', 'the residents\' association', 'the school governors', 'the youth club', 'the walking group', 'the friends of the park', 'the traders\' forum', 'the allotment society'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const TEMPLATES: ((r: () => number) => string)[] = [
  r => `In ${pick(r, MONTHS)} ${pick(r, GROUPS)} agreed to spend £${num(r, 2, 90)},${num(r, 100, 999)} on ${pick(r, THINGS)} in ${pick(r, PLACES)}.`,
  r => `Work on ${pick(r, THINGS)} took ${num(r, 2, 19)} weeks, ${pick(r, ['longer', 'shorter'])} than planned because of ${pick(r, ['the weather', 'a late delivery', 'a burst pipe', 'extra surveys', 'a change of contractor'])}.`,
  r => `${cap(pick(r, GROUPS))} counted ${num(r, 12, 980)} people using ${pick(r, THINGS)} on a ${pick(r, ['wet', 'dry', 'cold', 'busy', 'quiet'])} ${pick(r, ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'])}.`,
  r => `Residents of ${pick(r, PLACES)} asked for ${pick(r, ['better lighting', 'more benches', 'a safer crossing', 'longer opening hours', 'a new noticeboard', 'more bins'])} near ${pick(r, THINGS)}.`,
  r => `The survey had ${num(r, 40, 700)} replies, and ${num(r, 51, 94)} per cent of them supported the plan for ${pick(r, THINGS)}.`,
  r => `A meeting in ${pick(r, PLACES)} on ${num(r, 1, 28)} ${pick(r, MONTHS)} heard that ${pick(r, THINGS)} ${pick(r, ['needs repairs', 'is now finished', 'will close for a month', 'has a new owner', 'is busier than ever'])}.`,
  r => `${num(r, 3, 48)} volunteers gave ${num(r, 20, 900)} hours to ${pick(r, THINGS)}, mostly at weekends and in the school holidays.`,
  r => `The cost of ${pick(r, THINGS)} rose by ${num(r, 2, 31)} per cent, so ${pick(r, GROUPS)} will ${pick(r, ['review the budget', 'look for a second grant', 'delay the second phase', 'ask the county for help'])}.`,
];
function pick<T>(r: () => number, xs: readonly T[]): T { return xs[Math.floor(r() * xs.length)]!; }
function num(r: () => number, lo: number, hi: number): number { return lo + Math.floor(r() * (hi - lo + 1)); }
function cap(s: string): string { return s.charAt(0).toUpperCase() + s.slice(1); }

function longDoc(pages: number): DocSpec {
  const r = rng(20270101);
  const out: string[] = [];
  for (let p = 1; p <= pages; p++) {
    const paras: string[] = [];
    const markPara = p % 4 === 1 ? num(r, 0, 3) : -1;
    for (let k = 0; k < 4; k++) {
      const sentences = Array.from({ length: 4 + num(r, 0, 1) }, () => pick(r, TEMPLATES)(r));
      if (k === markPara) {
        const j = num(r, 0, sentences.length - 1);
        const words = sentences[j]!.split(' ');
        const a = num(r, 0, Math.max(0, words.length - 6));
        const b = Math.min(words.length, a + 3 + num(r, 0, 6));
        sentences[j] = [...words.slice(0, a), `[[${words.slice(a, b).join(' ')}]]`, ...words.slice(b)].join(' ').replace(/[.,]\]\]/, m => `]]${m[0]}`);
      }
      paras.push(`<p>${sentences.join(' ')}</p>`);
    }
    out.push(`<h2>Part ${p}: ${pick(r, PLACES)} and ${pick(r, THINGS).replace(/^the /, '')}</h2>${paras.join('')}<div class="folio">${p}</div>`);
  }
  return {
    name: 'long-200',
    what: `${pages}-page report, one quote every fourth page`,
    size: A4,
    css: `body { font: 11pt/1.5 Georgia, serif; } h2 { font-size: 14pt; margin: 0 0 5mm; } p { margin: 0 0 9pt; text-align: justify; }
.folio { position: absolute; bottom: 10mm; left: 0; right: 0; text-align: center; font-size: 9pt; color: #555; }`,
    pages: out,
  };
}

export const CORPUS: DocSpec[] = [letter, twoColumn, tables, ligatures, hyphenation, footnotes, cjk, listsHeadings, mixedStyles, duplicates, punctuation, slides, smallPrint, longDoc(200)];
