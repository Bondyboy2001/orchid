# Writes app/src/lib/editor/rArguments.ts: what R's everyday functions take,
# for completion (rPlace.ts), read from their own definitions. The base
# packages' come from R; the others' from their sources, parsed, never run:
#   Rscript scripts/r-arguments.R <folder of unpacked CRAN sources>
wanted <- list(
  base = "abs aperm apply array as.Date cat cbind rbind data.frame as.factor by cut data.matrix diff difftime do.call droplevels exists factor file.path Filter format formatC gsub grepl grep identical ifelse interaction intersect is.element jitter lapply list.files local log make.names mapply match match.arg matrix max mean merge message min nchar order outer paste paste0 prettyNum print prod range rank rapply readline readLines readRDS Reduce regmatches rep replace rev round row.names rowMeans rowSums colMeans colSums rownames sample sapply saveRDS scale scan seq signif sort source split sprintf startsWith stop strsplit strtoi sub subset substr sum sweep switch Sys.time system table tabulate tapply toString transform trimws tryCatch unique unlist unsplit vapply Vectorize warning which.max with within writeLines",
  stats = "aggregate anova aov ar arima as.formula ave binom.test chisq.test coef complete.cases confint cor cor.test cov cutree density dist dnorm pnorm qnorm rnorm dbinom rbinom rexp rgamma rpois rt runif rbeta ecdf fisher.test fitted glm hclust integrate kmeans kruskal.test ks.test lm loess lowess mad median model.matrix na.omit nls optim optimise optimize p.adjust pairwise.t.test poly prcomp predict quantile reshape resid residuals sd setNames shapiro.test smooth.spline spline step t.test ts TukeyHSD uniroot update var var.test weighted.mean wilcox.test",
  utils = "capture.output combn download.file head tail install.packages read.csv read.delim read.table stack str write.csv write.table",
  graphics = "abline axis barplot boxplot contour curve hist image layout legend lines matplot mosaicplot mtext pairs par persp pie plot points polygon segments stripchart text title",
  grDevices = "colorRampPalette jpeg pdf png rgb svg",
  dplyr = "across arrange bind_cols bind_rows case_when count distinct filter group_by if_else inner_join left_join right_join full_join anti_join semi_join lag lead mutate n_distinct ntile pull relocate rename rename_with rowwise select slice slice_head slice_tail slice_max slice_min slice_sample summarise summarize tally transmute ungroup",
  tidyr = "drop_na expand_grid fill nest pivot_longer pivot_wider replace_na separate separate_rows unite unnest complete crossing",
  ggplot2 = "aes annotate coord_cartesian coord_flip coord_polar element_line element_rect element_text facet_grid facet_wrap geom_abline geom_area geom_bar geom_boxplot geom_col geom_density geom_errorbar geom_histogram geom_hline geom_jitter geom_label geom_line geom_path geom_point geom_ribbon geom_rug geom_segment geom_smooth geom_step geom_text geom_tile geom_violin geom_vline ggplot ggsave guides labs scale_color_brewer scale_color_gradient scale_color_manual scale_colour_brewer scale_fill_brewer scale_fill_gradient scale_fill_manual scale_x_continuous scale_x_log10 scale_y_continuous scale_y_log10 stat_function stat_smooth stat_summary theme theme_bw theme_classic theme_minimal xlab xlim ylab ylim",
  readr = "read_csv read_delim read_tsv write_csv parse_number",
  stringr = "str_c str_detect str_extract str_extract_all str_pad str_remove str_replace str_replace_all str_split str_sub str_trim str_trunc str_wrap",
  purrr = "map map2 map_chr map_dbl map_df map_dfr map_int map_lgl pmap reduce walk keep",
  tibble = "as_tibble tibble rownames_to_column",
  forcats = "fct_infreq fct_lump fct_relevel fct_reorder fct_rev"
)
# Written as if needed, though they may be left out.
optional <- "^(data|subset|weights|na\\.action|start|etastart|mustart|offset|by|from|to|length\\.out|along\\.with|drop|mc\\.cores|main|xlab|ylab|xlim|ylim|col|row\\.names|y|breaks|labels|levels|control|index|newdata|k|h|size|SIMPLIFY|gp|nsmall|INDEX|times|each)$"
# What a method's `...` passes on, or R's definition leaves unsaid.
extra <- list(
  aes = "colour: color: fill: size: shape: alpha: linetype: linewidth: group: label: ymin: ymax: xmin: xmax: xend: yend: weight: sample:",
  geom = "colour: color: fill: size: shape: alpha: linetype: linewidth: width:",
  plot = "x y: type:p/l/b/o/h/s/n main: xlab: ylab: xlim: ylim: col: pch: cex: lty: lwd: log: las: axes:T add:F",
  labs = "title: subtitle: x: y: colour: color: fill: size: shape: caption: tag: alt:",
  text_layer = "hjust: vjust: angle: family: fontface:plain/bold/italic/bold.italic",
  seq = "from: to: by: length.out: along.with:",
  rep = "x times: each: length.out:",
  par = "mfrow: mfcol: mar: oma: cex: las: pch: bg: new:F xpd:F",
  tryCatch = "expr error: warning: message: finally:",
  element_text = "family: face:plain/bold/italic/bold.italic colour: color: size: hjust: vjust: angle: lineheight: margin:",
  element_line = "colour: color: linewidth: linetype: lineend: arrow:",
  element_rect = "fill: colour: color: linewidth: linetype:"
)
# Left out or not, these are written by their place, not their name.
placed <- strsplit(c(aes = "y", array = "dim", cor = "y", cut = "breaks", ggplot = "mapping", identical = "y", intersect = "y", lines = "y", matrix = "ncol", merge = "y", points = "y",
  rep = "times", segments = "x1 y1", seq = "from to", signif = "digits", subset = "subset", t.test = "y", tapply = "INDEX FUN", text = "y"), " ")
given <- list(family = c("gaussian", "binomial", "poisson", "Gamma", "quasibinomial", "quasipoisson"), position = c("identity", "stack", "dodge", "fill", "jitter"),
  formula = NULL, legend.position = c("none", "left", "right", "bottom", "top"), face = c("plain", "italic", "bold", "bold.italic"))
choices <- function(arg, default) {
  if (arg %in% names(given) && !is.null(given[[arg]])) return(if (arg == "family") paste0(given[[arg]], "()") else given[[arg]])
  if (is.call(default) && identical(default[[1]], quote(c)) && length(default) > 2 && all(vapply(as.list(default)[-1], is.character, NA))) {
    v <- unlist(as.list(default)[-1])
    if (all(grepl("^[A-Za-z][A-Za-z0-9._ -]*$", v))) return(v)
  }
}
entry <- function(fs) {
  out <- character()
  for (f in fs) for (arg in names(f)) {
    if (!nzchar(arg) || (arg %in% sub(":.*", "", out)) || grepl("^\\.(bibstyle|groups_|drop_)", arg)) next
    bare <- is.name(f[[arg]]) && !nzchar(as.character(f[[arg]]))
    default <- if (!bare) f[[arg]]
    v <- if (!bare || arg == "family") choices(arg, default)
    out <- c(out, if (arg == "...") "..."
      else if (!is.null(v)) paste0(arg, ":", paste(gsub(" ", "_", v), collapse = "/"))
      else if (!bare && (identical(default, quote(TRUE)) || identical(default, quote(T)))) paste0(arg, ":T")
      else if (!bare && (identical(default, quote(FALSE)) || identical(default, quote(F)))) paste0(arg, ":F")
      else if (!bare || (length(out) && grepl(optional, arg))) paste0(arg, ":") else arg)
  }
  paste(out, collapse = " ")
}
# ggplot2 makes most of its layers' functions: `make_constructor(GeomBar, just = 0.5)`.
layer <- function(call) {
  own <- as.list(call)[-(1:2)]
  own <- own[!names(own) %in% c("", "checks", "omit", "env")]
  first <- c("stat", "geom", "position")
  c(alist(mapping = NULL, data = NULL), own[names(own) %in% first], alist(position = NULL, ... = ), own[!names(own) %in% first], alist(na.rm = FALSE, show.legend = NA, inherit.aes = TRUE))
}
sourced <- function(dir) {
  env <- new.env()
  for (file in list.files(file.path(dir, "R"), "\\.[Rr]$", full.names = TRUE)) for (e in as.list(parse(file, keep.source = FALSE))) {
    if (!is.call(e) || !as.character(e[[1]])[1] %in% c("<-", "=")) next
    value <- e[[3]]
    made <- if (is.call(value)) as.character(value[[1]])[1] else ""
    takes <- if (made == "function") as.list(value[[2]])
      else if (made == "make_constructor") layer(value)
      else if (is.name(value)) get0(as.character(value), env, inherits = FALSE)
    if (!is.null(takes)) assign(as.character(e[[2]])[1], takes, env)
  }
  env
}
folder <- commandArgs(TRUE)[1]
lines <- character()
for (pkg in names(wanted)) {
  own <- pkg %in% c("base", "stats", "utils", "graphics", "grDevices")
  env <- if (own) asNamespace(pkg) else sourced(file.path(folder, pkg))
  find <- function(name) {
    f <- get0(name, env, inherits = own)
    if (own) as.list(if (is.primitive(f)) formals(args(f)) else formals(f)) else f
  }
  for (name in strsplit(wanted[[pkg]], " ")[[1]]) {
    if (name %in% names(extra) && name != "aes") {
      lines <- c(lines, paste(name, extra[[name]]))
      next
    }
    if (is.null(get0(name, env, inherits = own))) { message("not found: ", pkg, " ", name); next }
    fs <- list(find(name))
    # A generic's own `...` stands for what its usual method takes.
    for (m in paste0(name, c(".default", ".data.frame", ".formula"))) if (identical(names(fs[[1]])[length(fs[[1]])], "...") && !is.null(get0(m, env, inherits = own))) {
      method <- find(m)
      fs <- if (endsWith(m, ".default")) c(list(method), fs) else c(fs, list(method))
    }
    e <- entry(fs)
    if (name == "aes") e <- paste(sub(" \\.\\.\\.", "", e), extra$aes, "...")
    else if (startsWith(name, "geom_")) e <- sub(" \\.\\.\\.", paste0(" ", extra$geom, " ..."), e)
    if (name %in% c("geom_text", "geom_label")) e <- sub(" \\.\\.\\.", paste0(" ", extra$text_layer, " ..."), e)
    if (nzchar(e)) lines <- c(lines, sprintf("%s %s", name, e))
  }
}
for (name in names(placed)) {
  at <- startsWith(lines, paste0(name, " "))
  for (arg in placed[[name]]) lines[at] <- sub(paste0(" ", arg, ":[^ ]*"), paste0(" ", arg), lines[at])
}
lines <- sort(unique(lines), method = "radix")
stopifnot(!grepl("`|\\\\|\\$\\{", lines))
writeLines(c("// Written by scripts/r-arguments.R from R's and its packages' own definitions.",
  "// A line is a function and what it takes: `name:` may be left out, `name:T`",
  "// or `name:F` is a flag with that default, `name:a/b` one of those strings.",
  "export const R_ARGUMENTS = `", lines, "`;"), "app/src/lib/editor/rArguments.ts")
