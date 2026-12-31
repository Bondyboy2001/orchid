# Run as an R kernel starts: an error's traceback also names the cell's line,
# worded as IPython words one ("Cell In[3], line 2"), which IRkernel never
# says. If IRkernel or evaluate isn't as expected, the traceback stays as it was.
# No backslashes in this file: R's launcher reads it through a shell's echo.
local(tryCatch({
  kernel <- asNamespace("IRkernel")
  was <- get("format_stack", kernel)
  line_of <- function(calls) {
    for (frame in sys.frames()) {
      if (all(c("tles", "tle", "watcher") %in% ls(frame))) break
      frame <- NULL
    }
    if (is.null(frame)) return(NULL)
    # Each statement, comment and blank line of the cell is a source, and
    # is recorded as its turn comes: the last recorded is the one that failed.
    sources <- vapply(frame$tles, function(tle) tle$src, "")
    done <- environment(frame$watcher$push_source)$output
    at <- sum(vapply(done, inherits, NA, "source"))
    lines <- strsplit(paste(sources, collapse = ""), intToUtf8(10L), fixed = TRUE)[[1]]
    # The innermost call written on just one line of the cell is nearer than
    # its statement, which may be a loop or call a function of the cell's.
    bare <- function(text) gsub("[[:space:]]", "", text)
    code <- bare(sub("^[[:space:]]*#.*", "", lines))
    for (call in rev(calls)) {
      text <- bare(deparse(call))
      if (length(text) != 1L || !grepl("(", text, fixed = TRUE)) next
      on <- which(grepl(text, code, fixed = TRUE))
      if (length(on) == 1L) return(on)
    }
    before <- paste(sources[seq_len(at - 1L)], collapse = "")
    nchar(gsub(sprintf("[^%s]", intToUtf8(10L)), "", before)) + 1L
  }
  now <- function(calls) {
    out <- was(calls)
    line <- tryCatch(line_of(sys.calls()), error = function(e) NULL)
    if (is.null(line)) return(out)
    c(out, sprintf("Cell In[%d], line %d", get("execution_count", parent.frame()), line))
  }
  unlockBinding("format_stack", kernel)
  assign("format_stack", now, kernel)
  lockBinding("format_stack", kernel)
}, error = function(e) NULL))
# Completion after `library(` lists the packages installed.
tryCatch(utils::rc.settings(ipck = TRUE), error = function(e) NULL)
