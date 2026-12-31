// Written by scripts/r-arguments.R from R's and its packages' own definitions.
// A line is a function and what it takes: `name:` may be left out, `name:T`
// or `name:F` is a flag with that default, `name:a/b` one of those strings.
export const R_ARGUMENTS = `
Filter f x
Reduce f x init right:F accumulate:F simplify:T
TukeyHSD x which ordered:F conf.level: ...
Vectorize FUN vectorize.args: SIMPLIFY:T USE.NAMES:T
abline a: b: h: v: reg: coef: untf:F ...
abs x
across .cols .fns ... .names: .unpack:F
aes x y colour: color: fill: size: shape: alpha: linetype: linewidth: group: label: ymin: ymax: xmin: xmax: xend: yend: weight: sample: ...
aggregate x ... by: FUN simplify:T drop:T data: subset: na.action:
annotate geom x: y: xmin: xmax: ymin: ymax: xend: yend: ... na.rm:F
anova object ...
anti_join x y: by: copy:F ... na_matches:na/never
aov formula data: projections:F qr:T contrasts: ...
aperm a perm: resize:T ...
apply X MARGIN FUN ... simplify:T
ar x aic:T order.max: method:yule-walker/burg/ols/mle/yw na.action: series: ...
arima x order: seasonal: xreg: include.mean:T transform.pars:T fixed: init: method:CSS-ML/ML/CSS n.cond SSinit:Gardner1980/Rossignol2011 optim.method: optim.control: kappa:
arrange .data ... .by_group:F
array data: dim dimnames:
as.Date x ...
as.factor x
as.formula object env:
as_tibble x ... .rows: .name_repair:check_unique/unique/universal/minimal/unique_quiet/universal_quiet rownames:
ave x ... FUN:
axis side at: labels:T tick:T line: pos: outer:F font: lty: lwd: lwd.ticks: col: col.ticks: hadj: padj: gap.axis: ...
barplot height width: space: names.arg: legend.text: beside:F horiz:F density: angle: col: border: main: sub: xlab: ylab: xlim: ylim: xpd:T log: axes:T axisnames:T cex.axis: cex.names: inside:T plot:T axis.lty: offset: add:F ann: args.legend: orderH:none/incr/decr panel.first: panel.last: ... formula data: subset: na.action:
bind_cols ... .name_repair:unique/universal/check_unique/minimal
bind_rows ... .id:
binom.test x n p: alternative:two.sided/less/greater conf.level:
boxplot x ... range: width: varwidth:F notch:F outline:T names plot:T border: col: log: pars: ann: horizontal:F add:F at:
by data INDICES FUN ... simplify:T
capture.output ... file: append:F type:output/message split:F
case_when ... .default: .unmatched: .ptype: .size:
cat ... file: sep: fill:F labels: append:F
cbind ... deparse.level:
chisq.test x y: correct:T p: rescale.p:F simulate.p.value:F B:
coef object complete:T ...
colMeans x na.rm:F dims:
colSums x na.rm:F dims:
colorRampPalette colors ...
combn x m FUN: simplify:T ...
complete data ... fill: explicit:T
complete.cases ...
confint object parm level: ...
contour x: y: z nlevels: levels: labels: xlim: ylim: zlim: labcex: drawlabels:T method: vfont axes:T frame.plot: col: lty: lwd: add:F ...
coord_cartesian xlim: ylim: expand:T default:F clip: reverse: ratio:
coord_flip xlim: ylim: expand:T clip:
coord_polar theta: start: direction: clip:
cor x y use: method:pearson/kendall/spearman
cor.test x y: alternative:two.sided/less/greater method:pearson/kendall/spearman exact: conf.level: continuity:F ... formula data: subset: na.action:
count x ... wt: sort:F name:
cov x y: use: method:pearson/kendall/spearman
crossing ... .name_repair:
curve expr from: to: n: add:F type: xname: xlab: ylab: log: xlim: ...
cut x breaks labels: include.lowest:F right:T dig.lab: ordered_result:F ...
cutree tree k: h:
data.frame ... row.names: check.rows:F check.names:T fix.empty.names:T stringsAsFactors:F
data.matrix frame rownames.force:
dbinom x size: prob log:F
density x bw: adjust: kernel:gaussian/epanechnikov/rectangular/triangular/biweight/cosine/optcosine weights: window: width give.Rkern:F subdensity:F warnWbw: n: from: to: cut: ext: old.coords:F na.rm:F ...
diff x lag: differences: ...
difftime time1 time2 tz units:auto/secs/mins/hours/days/weeks
dist x method: diag:F upper:F p:
distinct .data ... .keep_all:F
dnorm x mean: sd: log:F
do.call what args quote:F envir:
download.file url destfile method quiet:F mode: cacheOK:T extra: headers: ...
drop_na data ...
droplevels x ... except: exclude
ecdf x
element_line colour: color: linewidth: linetype: lineend: arrow:
element_rect fill: colour: color: linewidth: linetype:
element_text family: face:plain/bold/italic/bold.italic colour: color: size: hjust: vjust: angle: lineheight: margin:
exists x where: envir: frame mode: inherits:T
expand_grid ... .name_repair: .vary:
facet_grid rows: cols: scales: space: shrink:T labeller: as.table:T switch: drop:T margins:F axes: axis.labels: facets:
facet_wrap facets nrow: ncol: scales: space: shrink:T labeller: as.table:T switch: drop:T dir: strip.position: axes: axis.labels:
factor x: levels: labels: exclude: ordered: nmax:
fct_infreq f w: ordered:
fct_lump f n prop w: other_level: ties.method:min/average/first/last/random/max
fct_relevel .f ... after:
fct_reorder .f .x .fun: ... .na_rm: .default: .desc:F
fct_rev f
file.path ... fsep:
fill data ... .by: .direction:down/up/downup/updown
filter .data ... .by: .preserve:F
fisher.test x y: workspace: hybrid:F hybridPars: control: or: alternative: conf.int:T conf.level: simulate.p.value:F B:
fitted object ...
format x trim:F digits: nsmall: justify:left/right/centre/none width: na.encode:T scientific: big.mark: big.interval: small.mark: small.interval: decimal.mark: zero.print: drop0trailing:F ... cut.names:T
formatC x digits: width: format: flag: mode: big.mark: big.interval: small.mark: small.interval: decimal.mark: preserve.width: zero.print: replace.zero:T drop0trailing:F
full_join x y: by: copy:F suffix: ... keep:
geom_abline mapping: data: stat: colour: color: fill: size: shape: alpha: linetype: linewidth: width: ... slope intercept na.rm:F show.legend: inherit.aes:F
geom_area mapping: data: stat: position:identity/stack/dodge/fill/jitter colour: color: fill: size: shape: alpha: linetype: linewidth: width: ... orientation: outline.type: na.rm:F show.legend: inherit.aes:T
geom_bar mapping: data: stat: position:identity/stack/dodge/fill/jitter colour: color: fill: size: shape: alpha: linetype: linewidth: width: ... just: na.rm:F show.legend: inherit.aes:T
geom_boxplot mapping: data: stat: position:identity/stack/dodge/fill/jitter colour: color: fill: size: shape: alpha: linetype: linewidth: width: ... outliers:T outlier.colour: outlier.color: outlier.fill: outlier.shape: outlier.size: outlier.stroke: outlier.alpha: whisker.colour: whisker.color: whisker.linetype: whisker.linewidth: staple.colour: staple.color: staple.linetype: staple.linewidth: median.colour: median.color: median.linetype: median.linewidth: box.colour: box.color: box.linetype: box.linewidth: notch:F notchwidth: staplewidth: varwidth:F na.rm:F orientation: show.legend: inherit.aes:T
geom_col mapping: data: position:identity/stack/dodge/fill/jitter colour: color: fill: size: shape: alpha: linetype: linewidth: width: ... just: na.rm:F show.legend: inherit.aes:T
geom_density mapping: data: stat: position:identity/stack/dodge/fill/jitter colour: color: fill: size: shape: alpha: linetype: linewidth: width: ... outline.type: na.rm:F show.legend: inherit.aes:T
geom_errorbar mapping: data: position:identity/stack/dodge/fill/jitter colour: color: fill: size: shape: alpha: linetype: linewidth: width: ... orientation: na.rm:F show.legend: inherit.aes:T
geom_histogram mapping: data: stat: position:identity/stack/dodge/fill/jitter colour: color: fill: size: shape: alpha: linetype: linewidth: width: ... binwidth: bins: orientation: na.rm:F show.legend: inherit.aes:T
geom_hline mapping: data: stat: position:identity/stack/dodge/fill/jitter colour: color: fill: size: shape: alpha: linetype: linewidth: width: ... yintercept na.rm:F show.legend: inherit.aes:F
geom_jitter mapping: data: stat: position:identity/stack/dodge/fill/jitter colour: color: fill: size: shape: alpha: linetype: linewidth: width: ... width: height: na.rm:F show.legend: inherit.aes:T
geom_label mapping: data: stat: position:identity/stack/dodge/fill/jitter colour: color: fill: size: shape: alpha: linetype: linewidth: width: hjust: vjust: angle: family: fontface:plain/bold/italic/bold.italic ... parse:F label.padding: label.r: label.size: border.colour: border.color: text.colour: text.color: size.unit: na.rm:F show.legend: inherit.aes:T
geom_line mapping: data: position:identity/stack/dodge/fill/jitter colour: color: fill: size: shape: alpha: linetype: linewidth: width: ... orientation: na.rm:F show.legend: inherit.aes:T
geom_path mapping: data: position:identity/stack/dodge/fill/jitter colour: color: fill: size: shape: alpha: linetype: linewidth: width: ... na.rm:F show.legend: inherit.aes:T
geom_point mapping: data: position:identity/stack/dodge/fill/jitter colour: color: fill: size: shape: alpha: linetype: linewidth: width: ... na.rm:F show.legend: inherit.aes:T
geom_ribbon mapping: data: position:identity/stack/dodge/fill/jitter colour: color: fill: size: shape: alpha: linetype: linewidth: width: ... orientation: na.rm:F show.legend: inherit.aes:T
geom_rug mapping: data: position:identity/stack/dodge/fill/jitter colour: color: fill: size: shape: alpha: linetype: linewidth: width: ... na.rm:F show.legend: inherit.aes:T
geom_segment mapping: data: position:identity/stack/dodge/fill/jitter colour: color: fill: size: shape: alpha: linetype: linewidth: width: ... na.rm:F show.legend: inherit.aes:T
geom_smooth mapping: data: stat: position:identity/stack/dodge/fill/jitter colour: color: fill: size: shape: alpha: linetype: linewidth: width: ... method: formula: se:T na.rm:F orientation: show.legend: inherit.aes:T
geom_step mapping: data: position:identity/stack/dodge/fill/jitter colour: color: fill: size: shape: alpha: linetype: linewidth: width: ... orientation: na.rm:F show.legend: inherit.aes:T
geom_text mapping: data: position:identity/stack/dodge/fill/jitter colour: color: fill: size: shape: alpha: linetype: linewidth: width: hjust: vjust: angle: family: fontface:plain/bold/italic/bold.italic ... na.rm:F show.legend: inherit.aes:T
geom_tile mapping: data: position:identity/stack/dodge/fill/jitter colour: color: fill: size: shape: alpha: linetype: linewidth: width: ... na.rm:F show.legend: inherit.aes:T
geom_violin mapping: data: stat: position:identity/stack/dodge/fill/jitter colour: color: fill: size: shape: alpha: linetype: linewidth: width: ... trim:T bounds: quantile.colour: quantile.color: quantile.linetype: quantile.linewidth: draw_quantiles: scale: na.rm:F orientation: show.legend: inherit.aes:T
geom_vline mapping: data: stat: position:identity/stack/dodge/fill/jitter colour: color: fill: size: shape: alpha: linetype: linewidth: width: ... xintercept na.rm:F show.legend: inherit.aes:F
ggplot data: mapping ... environment:
ggsave filename plot: device: path: scale: width: height: units:in/cm/mm/px dpi: limitsize:T bg: create.dir:F ...
glm formula family:gaussian()/binomial()/poisson()/Gamma()/quasibinomial()/quasipoisson() data: weights: subset: na.action: start: etastart: mustart: offset: control: model:T method: x:F y:T singular.ok:T contrasts: ...
grep pattern x ignore.case:F perl:F value:F fixed:F useBytes:F invert:F
grepl pattern x ignore.case:F perl:F fixed:F useBytes:F
group_by .data ... .add:F .drop:
gsub pattern replacement x ignore.case:F perl:F fixed:F useBytes:F
guides ...
hclust d method: members:
head x n: ...
hist x breaks: freq: probability: include.lowest:T right:T fuzz: density: angle: col: border: main: xlim: ylim: xlab: ylab: axes:T plot:T labels:F nclass: warn.unused:T panel.first: ...
identical x y num.eq:T single.NA:T attrib.as.set:T ignore.bytecode:T ignore.environment:F ignore.srcref:T extptr.as.ref:F
if_else condition true false missing: ... ptype: size:
ifelse test yes no
image x: y: z zlim: xlim: ylim: col: add:F xaxs: yaxs: xlab: ylab: breaks: oldstyle:F useRaster ...
inner_join x y: by: copy:F suffix: ... keep:
install.packages pkgs lib repos: contriburl: method available: destdir: dependencies: type: configure.args: configure.vars: clean:F Ncpus: verbose: libs_only:F INSTALL_opts quiet:F keep_outputs:F ...
integrate f lower upper ... subdivisions: rel.tol: abs.tol: stop.on.error:T keep.xy:F aux:
interaction ... drop:F sep: lex.order:F
intersect x y
is.element el set
jitter x factor: amount:
jpeg filename: width: height: units: pointsize: quality: bg: res: ... type:cairo/Xlib/quartz antialias
keep .x .p ... .progress:F
kmeans x centers iter.max: nstart: algorithm:Hartigan-Wong/Lloyd/Forgy/MacQueen trace:F
kruskal.test x g ... formula data: subset: na.action:
ks.test x y: ... alternative:two.sided/less/greater exact: simulate.p.value:F B:
labs title: subtitle: x: y: colour: color: fill: size: shape: caption: tag: alt:
lag x n: default: order_by: ...
lapply X FUN ...
layout mat widths: heights: respect:F
lead x n: default: order_by: ...
left_join x y: by: copy:F suffix: ... keep:
legend x y: legend fill: col: border: lty lwd pch angle: density: bty: bg: box.lwd: box.lty: box.col: pt.bg: cex: pt.cex: pt.lwd: xjust: yjust: x.intersp: y.intersp: adj: text.width: text.col: text.font: merge: trace:F plot:T ncol: horiz:F title: inset: xpd title.col: title.adj: title.cex: title.font: seg.len:
lines x y type: ... formula data: subset:
list.files path: pattern: all.files:F full.names:F recursive:F ignore.case:F include.dirs:F no..:F fixed:F
lm formula data: subset: weights: na.action: method: model:T x:F y:F qr:T singular.ok:T contrasts: offset: ...
local expr envir:
loess formula data: weights: subset: na.action: model:F span: enp.target degree: parametric:F drop.square:F normalize:T family:gaussian()/binomial()/poisson()/Gamma()/quasibinomial()/quasipoisson() method:loess/model.frame control: ...
log x base:
lowess x y: f: iter: delta:
mad x center: constant: na.rm:F low:F high:F
make.names names unique:F allow_:T
map .x .f ... .progress:F
map2 .x .y .f ... .progress:F
map_chr .x .f ... .progress:F
map_dbl .x .f ... .progress:F
map_df .x .f ... .id:
map_dfr .x .f ... .id:
map_int .x .f ... .progress:F
map_lgl .x .f ... .progress:F
mapply FUN ... MoreArgs: SIMPLIFY:T USE.NAMES:T
match x table nomatch: incomparables:
match.arg arg choices several.ok:F
matplot x y: type: lty: lwd: lend: pch: col: cex: bg: xlab: ylab: xlim: ylim: log: ... add:F verbose:
matrix data: nrow: ncol byrow:F dimnames:
max ... na.rm:F
mean x trim: na.rm:F ...
median x na.rm:F ...
merge x y ... by: by.x: by.y: all:F all.x: all.y: sort:T suffixes: no.dups:T incomparables:
message ... domain: appendLF:T
min ... na.rm:F
model.matrix object data: contrasts.arg: xlev: ...
mosaicplot x main: sub: xlab: ylab: sort: off: dir: color: shade:F margin: cex.axis: las: border: type:pearson/deviance/FT ... formula data: subset: na.action:
mtext text side: line: outer:F at: adj: padj: cex: col: font: ...
mutate .data ... .by: .keep:all/used/unused/none .before: .after:
n_distinct ... na.rm:F
na.omit object ...
nchar x type: allowNA:F keepNA:
nest .data ... .by: .key: .names_sep:
nls formula data: start: control: algorithm:default/plinear/port trace:F subset: weights: na.action: model:F lower: upper: ...
ntile x: n
optim par fn gr: ... method:Nelder-Mead/BFGS/CG/L-BFGS-B/SANN/Brent lower: upper: control: hessian:F
optimise f interval ... lower: upper: maximum:F tol:
optimize f interval ... lower: upper: maximum:F tol:
order ... na.last:T decreasing:F method:auto/shell/radix
outer X Y FUN: ...
p.adjust p method: n:
pairs x labels: panel: ... horInd: verInd: lower.panel: upper.panel: diag.panel: text.panel: label.pos: line.main: cex.labels: font.labels: row1attop:T gap: log: horOdd: verOdd:
pairwise.t.test x g p.adjust.method: pool.sd: paired:F alternative:two.sided/less/greater ...
par mfrow: mfcol: mar: oma: cex: las: pch: bg: new:F xpd:F
parse_number x na: locale: trim_ws:T
paste ... sep: collapse: recycle0:F
paste0 ... collapse: recycle0:F
pdf file: width height onefile family:gaussian()/binomial()/poisson()/Gamma()/quasibinomial()/quasipoisson() title fonts version paper encoding bg fg pointsize pagecentre colormodel useDingbats useKerning fillOddEven compress timestamp producer author
persp x: y: z xlim: ylim: zlim: xlab: ylab: zlab: main: sub: theta: phi: r: d: scale:T expand: col: border: ltheta: lphi: shade: box:T axes:T nticks: ticktype: ...
pie x labels: edges: radius: clockwise:F init.angle: density: angle: col: border: lty: main: ...
pivot_longer data cols ... cols_vary: names_to: names_prefix: names_sep: names_pattern: names_ptypes: names_transform: names_repair: values_to: values_drop_na:F values_ptypes: values_transform:
pivot_wider data ... id_cols: id_expand:F names_from: names_prefix: names_sep: names_glue: names_sort:F names_vary: names_expand:F names_repair: values_from: values_fill: values_fn: unused_fn:
plot x y: type:p/l/b/o/h/s/n main: xlab: ylab: xlim: ylim: col: pch: cex: lty: lwd: log: las: axes:T add:F
pmap .l .f ... .progress:F
png filename: width: height: units: pointsize: bg: res: ... type:cairo/cairo-png/Xlib/quartz antialias
pnorm q mean: sd: lower.tail:T log.p:F
points x y type: ... formula data: subset:
poly x ... degree: coefs: raw:F simple:F
polygon x y: density: angle: border: col: lty: ... fillOddEven:F
prcomp x retx:T center:T scale.:F tol: rank.: ... formula data: subset: na.action:
predict object ...
prettyNum x big.mark: big.interval: small.mark: small.interval: decimal.mark: input.d.mark: preserve.width:common/individual/none zero.print: replace.zero:F drop0trailing:F is.cmplx: ...
print x digits: quote:T na.print: print.gap: right:F max: width: useSource:T ... row.names:T
prod ... na.rm:F
pull .data var: name: ...
qnorm p mean: sd: lower.tail:T log.p:F
quantile x probs: na.rm:F names:T type: digits: fuzz: ...
range ... na.rm:F
rank x na.last:T ties.method:average/first/last/random/max/min
rapply object f classes: deflt: how:unlist/replace/list ...
rbeta n shape1 shape2 ncp:
rbind ... deparse.level:
rbinom n size: prob
read.csv file header:T sep: quote: dec: fill:T comment.char: ...
read.delim file header:T sep: quote: dec: fill:T comment.char: ...
read.table file header:F sep: quote: dec: numerals:allow.loss/warn.loss/no.loss row.names: col.names as.is: tryLogical:T na.strings: colClasses: nrows: skip: check.names:T fill: strip.white:F blank.lines.skip:T comment.char: allowEscapes:F flush:F stringsAsFactors:F fileEncoding: encoding: text skipNul:F
readLines con: n: ok:T warn:T encoding: skipNul:F
readRDS file refhook:
read_csv file col_names:T col_types: col_select: id: locale: na: quoted_na: quote: comment: trim_ws:T skip: n_max: guess_max: name_repair: num_threads: progress: show_col_types: skip_empty_rows:T lazy:
read_delim file delim: quote: escape_backslash:F escape_double:T col_names:T col_types: col_select: id: locale: na: quoted_na: comment: trim_ws:F skip: n_max: guess_max: name_repair: num_threads: progress: show_col_types: skip_empty_rows:T lazy:
read_tsv file col_names:T col_types: col_select: id: locale: na: quoted_na: quote: comment: trim_ws:T skip: n_max: guess_max: progress: name_repair: num_threads: show_col_types: skip_empty_rows:T lazy:
readline prompt:
reduce .x .f ... .init .dir:forward/backward
regmatches x m invert:F
relocate .data ... .before: .after:
rename .data ...
rename_with .data .fn .cols: ...
rep x times each: length.out:
replace x list values
replace_na data replace: ...
reshape data varying: v.names: timevar: idvar: ids: times: drop: direction new.row.names: sep: split:
resid object ...
residuals object ...
rev x
rexp n rate:
rgamma n shape rate: scale:
rgb red green blue alpha names: maxColorValue:
right_join x y: by: copy:F suffix: ... keep:
rnorm n mean: sd:
round x digits: ...
row.names x
rowMeans x na.rm:F dims:
rowSums x na.rm:F dims:
rownames x do.NULL:T prefix:
rownames_to_column .data var:
rowwise data ...
rpois n lambda
rt n df ncp
runif n min: max:
sample x size: replace:F prob:
sapply X FUN ... simplify:T USE.NAMES:T
saveRDS object file: ascii:F version: compress:T refhook:
scale x center:T scale:T
scale_color_brewer name: ... type: palette: direction: aesthetics:
scale_color_gradient name: ... low: high: space: na.value: guide: aesthetics:
scale_color_manual ... values aesthetics: breaks: na.value:
scale_colour_brewer name: ... type: palette: direction: aesthetics:
scale_fill_brewer name: ... type: palette: direction: aesthetics:
scale_fill_gradient name: ... low: high: space: na.value: guide: aesthetics:
scale_fill_manual ... values aesthetics: breaks: na.value:
scale_x_continuous name: breaks: minor_breaks: n.breaks: labels: limits: expand: oob: na.value: transform: trans: guide: position:identity/stack/dodge/fill/jitter sec.axis:
scale_x_log10 ...
scale_y_continuous name: breaks: minor_breaks: n.breaks: labels: limits: expand: oob: na.value: transform: trans: guide: position:identity/stack/dodge/fill/jitter sec.axis:
scale_y_log10 ...
scan file: what: nmax: n: sep: quote: dec: skip: nlines: na.strings: flush:F fill:F strip.white:F quiet:F blank.lines.skip:T multi.line:T comment.char: allowEscapes:F fileEncoding: encoding: text skipNul:F
sd x na.rm:F
segments x0 y0 x1 y1 col: lty: lwd: ...
select .data ...
semi_join x y: by: copy:F ... na_matches:na/never
separate data col: into sep: remove:T convert:F extra: fill: ...
separate_rows data ... sep: convert:F
seq from to by: length.out: along.with:
setNames object: nm
shapiro.test x
signif x digits
slice .data ... .by: .preserve:F
slice_head .data ... n prop by:
slice_max .data order_by ... n prop by: with_ties:T na_rm:F
slice_min .data order_by ... n prop by: with_ties:T na_rm:F
slice_sample .data ... n prop by: weight_by: replace:F
slice_tail .data ... n prop by:
smooth.spline x y: w: df spar: lambda: cv:F all.knots:F nknots: keep.data:T df.offset: penalty: control.spar: tol: keep.stuff:F
sort x decreasing:F na.last: ...
source file local:F echo: print.eval: exprs spaced: verbose: prompt.echo: max.deparse.length: width.cutoff: deparseCtrl: chdir:F catch.aborts:F encoding: continue.echo: skip.echo: keep.source:
spline x y: n: method: xmin: xmax: xout ties:
split x f drop:F sep: lex.order:F ...
sprintf fmt ...
stack x drop:F ... select
startsWith x prefix
stat_function mapping: data: geom: position:identity/stack/dodge/fill/jitter ... fun na.rm:F show.legend: inherit.aes:T
stat_smooth mapping: data: geom: position:identity/stack/dodge/fill/jitter ... orientation: na.rm:F show.legend: inherit.aes:T
stat_summary mapping: data: geom: position:identity/stack/dodge/fill/jitter ... fun.data: fun: fun.max: fun.min: fun.args: na.rm:F orientation: show.legend: inherit.aes:T fun.y: fun.ymin: fun.ymax:
step object scope scale: direction:both/backward/forward trace: keep: steps: k: ...
stop ... call.:T domain:
str object max.level: vec.len: digits.d: nchar.max: give.attr:T drop.deparse.attr: give.head:T give.length: width: nest.lev: indent.str: comp.str: no.list:F envir: strict.width: formatNum: list.len: deparse.lines: ...
str_c ... sep: collapse:
str_detect string pattern negate:F
str_extract string pattern group:
str_extract_all string pattern simplify:F
str_pad string width side:left/right/both pad: use_width:T
str_remove string pattern
str_replace string pattern replacement
str_replace_all string pattern replacement
str_split string pattern n: simplify:F
str_sub string start: end:
str_trim string side:both/left/right
str_trunc string width side:right/left/center ellipsis:
str_wrap string width: indent: exdent: whitespace_only:T
stripchart x method: jitter: offset: vertical:F group.names add:F at: xlim: ylim: ylab: xlab: dlab: glab: log: pch: col: cex: axes:T frame.plot: ... data: subset: na.action:
strsplit x split fixed:F perl:F useBytes:F
strtoi x base:
sub pattern replacement x ignore.case:F perl:F fixed:F useBytes:F
subset x subset ... select drop:F
substr x start: stop
sum ... na.rm:F
summarise .data ... .by: .groups:
summarize .data ... .by: .groups:
svg filename: width: height: pointsize: onefile:F family:gaussian()/binomial()/poisson()/Gamma()/quasibinomial()/quasipoisson() bg: antialias:default/none/gray/subpixel symbolfamily
sweep x MARGIN STATS FUN: check.margin:T ...
switch EXPR ...
system command intern:F ignore.stdout:F ignore.stderr:F wait:T input: show.output.on.console:T minimized:F invisible:T timeout: receive.console.signals:
t.test x y alternative:two.sided/less/greater mu: paired:F var.equal:F conf.level: ... formula data: subset: na.action:
table ... exclude: useNA:no/ifany/always dnn: deparse.level:
tabulate bin nbins:
tail x n: keepnums:F addrownums ...
tally x wt: sort:F name:
tapply X INDEX FUN ... default: simplify:T
text x y labels: adj: pos: offset: vfont: cex: col: font: ... formula data: subset:
theme ... line rect text title point polygon geom spacing margins aspect.ratio axis.title axis.title.x axis.title.x.top axis.title.x.bottom axis.title.y axis.title.y.left axis.title.y.right axis.text axis.text.x axis.text.x.top axis.text.x.bottom axis.text.y axis.text.y.left axis.text.y.right axis.text.theta axis.text.r axis.ticks axis.ticks.x axis.ticks.x.top axis.ticks.x.bottom axis.ticks.y axis.ticks.y.left axis.ticks.y.right axis.ticks.theta axis.ticks.r axis.minor.ticks.x.top axis.minor.ticks.x.bottom axis.minor.ticks.y.left axis.minor.ticks.y.right axis.minor.ticks.theta axis.minor.ticks.r axis.ticks.length axis.ticks.length.x axis.ticks.length.x.top axis.ticks.length.x.bottom axis.ticks.length.y axis.ticks.length.y.left axis.ticks.length.y.right axis.ticks.length.theta axis.ticks.length.r axis.minor.ticks.length axis.minor.ticks.length.x axis.minor.ticks.length.x.top axis.minor.ticks.length.x.bottom axis.minor.ticks.length.y axis.minor.ticks.length.y.left axis.minor.ticks.length.y.right axis.minor.ticks.length.theta axis.minor.ticks.length.r axis.line axis.line.x axis.line.x.top axis.line.x.bottom axis.line.y axis.line.y.left axis.line.y.right axis.line.theta axis.line.r legend.background legend.margin legend.spacing legend.spacing.x legend.spacing.y legend.key legend.key.size legend.key.height legend.key.width legend.key.spacing legend.key.spacing.x legend.key.spacing.y legend.key.justification legend.frame legend.ticks legend.ticks.length legend.axis.line legend.text legend.text.position legend.title legend.title.position legend.position legend.position.inside legend.direction legend.byrow legend.justification legend.justification.top legend.justification.bottom legend.justification.left legend.justification.right legend.justification.inside legend.location legend.box legend.box.just legend.box.margin legend.box.background legend.box.spacing panel.background panel.border panel.spacing panel.spacing.x panel.spacing.y panel.grid panel.grid.major panel.grid.minor panel.grid.major.x panel.grid.major.y panel.grid.minor.x panel.grid.minor.y panel.ontop panel.widths panel.heights plot.background plot.title plot.title.position plot.subtitle plot.caption plot.caption.position plot.tag plot.tag.position plot.tag.location plot.margin strip.background strip.background.x strip.background.y strip.clip strip.placement strip.text strip.text.x strip.text.x.bottom strip.text.x.top strip.text.y strip.text.y.left strip.text.y.right strip.switch.pad.grid strip.switch.pad.wrap complete:F validate:T
theme_bw base_size: base_family: header_family: base_line_size: base_rect_size: ink: paper: accent:
theme_classic base_size: base_family: header_family: base_line_size: base_rect_size: ink: paper: accent:
theme_minimal base_size: base_family: header_family: base_line_size: base_rect_size: ink: paper: accent:
tibble ... .rows: .name_repair:check_unique/unique/universal/minimal/unique_quiet/universal_quiet
title main: sub: xlab: ylab: line: outer:F ...
toString x width: ...
transform _data ...
transmute .data ...
trimws x which:both/left/right whitespace:
tryCatch expr error: warning: message: finally:
ts data: start: end: frequency: deltat: ts.eps: class: names:
ungroup x ...
unique x incomparables:F fromLast:F nmax: ...
uniroot f interval ... lower: upper: f.lower: f.upper: extendInt:no/yes/downX/upX check.conv:F tol: maxiter: trace:
unite data col: ... sep: remove:T na.rm:F
unlist x recursive:T use.names:T
unnest data cols ... keep_empty:F ptype: names_sep: names_repair: .drop: .id: .sep: .preserve:
unsplit value f drop:F
update object formula. ... evaluate:T
vapply X FUN FUN.VALUE ... USE.NAMES:T
var x y: na.rm:F use
var.test x y: ratio: alternative:two.sided/less/greater conf.level: ... formula data: subset: na.action:
walk .x .f ... .progress:F
warning ... call.:T immediate.:F noBreaks.:F domain:
weighted.mean x w ... na.rm:F
which.max x
wilcox.test x y: alternative:two.sided/less/greater mu: paired:F exact: correct:T conf.int:F conf.level: tol.root: digits.rank: ... formula data: subset: na.action:
with data expr ...
within data expr ...
write.csv ...
write.table x file: append:F quote:T sep: eol: na: dec: row.names:T col.names:T qmethod:escape/double fileEncoding:
writeLines text con: sep: useBytes:F
write_csv x file na: append:F col_names: quote:needed/all/none escape:double/backslash/none eol: num_threads: progress:
xlab label
xlim ...
ylab label
ylim ...
`;
