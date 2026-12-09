import EpochLean

/-!
# The executable the differential harness calls

`epochgrid` reads a grid file and writes one result per grid point on
stdout, so the Node harness in `lean/diff/` can feed the *same* grid to this
executable and to `src/lib` and compare the outputs.

Usage:

    epochgrid <grid-file>

Grid line format, one point per line:

    P <length> <percentNum>   percentile index, percentile = percentNum / 100
    R <p> <o> <m>             PERT risk level for spread (p - o) / m
    F <vNum> <vDen> <count>    correction factor for count identical vNum/vDen records

Output format, one line per grid line, in order:

    P -> the index as an integer
    R -> `low`, `medium` or `high`
    F -> the factor in hundredths as an integer

A line that is not a grid point produces `?`.
-/
namespace EpochGrid

open EpochLean

/-- The percentile index for `length` samples at the percentile `num / 100`.

A non-positive length gives 0, exactly as the shipped guard `length <= 0`
does. -/
def percentile (length num : Int) : Int :=
  Int.ofNat (percentileIndex length.toNat num.toNat)
/-- The PERT risk level for the exact spread `(p - o) / m`. -/
def risk (p o m : Int) : String :=
  let lvl := pertRiskLevel p o m
  match lvl with
  | RiskLevel.low => "low"
  | RiskLevel.medium => "medium"
  | RiskLevel.high => "high"

/-- The correction factor in hundredths for the value `vNum / vDen`.

A non-positive denominator is outside the rule's domain (the shipped value is
a ratio of positive hours) and yields 0. -/
def factor (vNum vDen : Int) : Int :=
  if h : 0 < vDen then factorHundredths vNum vDen h else 0

/-- One grid line: its kind and its arguments. -/
inductive Point where
  | percentile (length num : Int)
  | risk (p o m : Int)
  | factor (vNum vDen : Int) (count : Nat)

/-- Parse one grid line. `none` for a line that is not a grid point. -/
def parsePoint (line : String) : Option Point :=
  match (line.splitOn " ").filter (· != "") with
  | ["P", l, n] => some (Point.percentile (toInt l) (toInt n))
  | ["R", p, o, m] => some (Point.risk (toInt p) (toInt o) (toInt m))
  | ["F", n, d, count] => some (Point.factor (toInt n) (toInt d) (toInt count).toNat)
  | _ => none
where
  /-- Parse an integer field. A field that is not an integer becomes 0. -/
  toInt (s : String) : Int := s.toInt?.getD 0

/-- The result line for one grid point. -/
def evaluate : Point → String
  | .percentile l n => toString (percentile l n)
  | .risk p o m => risk p o m
  | .factor n d count => if groupHasFactor count then toString (factor n d) else "none"
end EpochGrid

/-- Read a grid file and write one result per grid point to stdout. -/
def main (args : List String) : IO Unit := do
  match args with
  | [] => IO.println "usage: epochgrid <grid-file>"
  | path :: _ =>
    let content ← IO.FS.readFile (System.FilePath.mk path)
    for line in content.splitOn "\n" do
      if line != "" then
        match EpochGrid.parsePoint line with
        | some p => IO.println (EpochGrid.evaluate p)
        | none => IO.println "?"
