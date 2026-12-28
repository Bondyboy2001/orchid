# Formatter inputs

Each fence lists the language labels to test with the same input.

```python py manim
# Score rows
class Counter:
 def count(self,rows):
  total=0

  hits=0
  # Scan rows
  # Keep row order
  for row in rows:
   subtotal=0
   # Scan values
   for x in row:
    value=x*2
    if value>0:
     subtotal+=value # positive
     hits+=1
    else:
     continue
    value+=1
   total+=subtotal
  # Report score
  return total+hits
 # Reset score
 def reset(self):
  self.total=0
def score(rows):
 return Counter().count(rows)
```

```julia
struct Counter
 scale::Int
end
# Score rows
function countrows(c::Counter,rows)
total=0

hits=0
# Scan rows
# Keep row order
for row in rows
subtotal=0
# Scan values
for x in row
value=x*c.scale
if value>0
subtotal+=value # positive
hits+=1
else
continue
end
value+=1
end
total+=subtotal
end
# Report score
return total+hits
end
function score(rows)
return countrows(Counter(2),rows)
end
```

```r
Counter<-function(scale){structure(list(scale=scale),class="Counter")}
# Score rows
count.Counter<-function(c,rows){
total<-0

hits<-0
# Scan rows
# Keep row order
for(row in rows){
subtotal<-0
# Scan values
for(x in row){
value<-x*c$scale
if(value>0){
subtotal<-subtotal+value # positive
hits<-hits+1
}else{
next
}
value<-value+1
}
total<-total+subtotal
}
# Report score
return(total+hits)
}
score<-function(rows){count.Counter(Counter(2),rows)}
```

```c h
typedef struct {int scale;} Counter;
// Score rows
int count(int rows[2][3]){
int total=0;

int hits=0;
// Scan rows
// Keep row order
for(int i=0;i<2;i++){
int subtotal=0;
// Scan values
for(int j=0;j<3;j++){
int value=rows[i][j]*2;
if(value>0){
subtotal+=value; // positive
hits++;
}else{
continue;
}
value++;
}
total+=subtotal;
}
// Report score
return total+hits;
}
int score(int rows[2][3]){return count(rows);}
```

```cpp c++ hpp hh hxx
// Score rows
class Counter{
public:
int count(int rows[2][3]){
int total=0;

int hits=0;
// Scan rows
// Keep row order
for(int i=0;i<2;i++){
int subtotal=0;
// Scan values
for(int j=0;j<3;j++){
int value=rows[i][j]*2;
if(value>0){
subtotal+=value; // positive
hits++;
}else{
continue;
}
value++;
}
total+=subtotal;
}
// Report score
return total+hits;
}
// Reset score
void reset(){total=0;}
private:
int total;
};
int score(int rows[2][3]){return Counter().count(rows);}
```

```js mjs cjs
// Score rows
class Counter{
count(rows){
let total=0;

let hits=0;
// Scan rows
// Keep row order
for(let i=0;i<2;i++){
let subtotal=0;
// Scan values
for(let j=0;j<3;j++){
let value=rows[i][j]*2;
if(value>0){
subtotal+=value; // positive
hits++;
}else{
continue;
}
value++;
}
total+=subtotal;
}
// Report score
return total+hits;
}
// Reset score
reset(){return 0;}
}
function score(rows){return new Counter().count(rows);}
```

```jsx
// Score rows
class Counter{
count(rows){
let total=0;

let hits=0;
// Scan rows
// Keep row order
for(let i=0;i<2;i++){
let subtotal=0;
// Scan values
for(let j=0;j<3;j++){
let value=rows[i][j]*2;
if(value>0){
subtotal+=value; // positive
hits++;
}else{
continue;
}
value++;
}
total+=subtotal;
}
// Report score
return total+hits;
}
// Reset score
reset(){return 0;}
}
function score(rows){return new Counter().count(rows);}
const view=<div>{score([[1,2,3],[4,5,6]])}</div>
```

```ts mts cts
// Score rows
class Counter{
count(rows:number[][]){
let total=0;

let hits=0;
// Scan rows
// Keep row order
for(let i=0;i<2;i++){
let subtotal=0;
// Scan values
for(let j=0;j<3;j++){
let value=rows[i][j]*2;
if(value>0){
subtotal+=value; // positive
hits++;
}else{
continue;
}
value++;
}
total+=subtotal;
}
// Report score
return total+hits;
}
// Reset score
reset(){return 0;}
}
function score(rows:number[][]){return new Counter().count(rows);}
```

```tsx
// Score rows
class Counter{
count(rows:number[][]){
let total=0;

let hits=0;
// Scan rows
// Keep row order
for(let i=0;i<2;i++){
let subtotal=0;
// Scan values
for(let j=0;j<3;j++){
let value=rows[i][j]*2;
if(value>0){
subtotal+=value; // positive
hits++;
}else{
continue;
}
value++;
}
total+=subtotal;
}
// Report score
return total+hits;
}
// Reset score
reset(){return 0;}
}
function score(rows:number[][]){return new Counter().count(rows);}
const view=<div>{score([[1,2,3],[4,5,6]])}</div>
```

```go
package main
type Counter struct{scale int}
// Score rows
func (c Counter) count(rows [2][3]int) int {
total:=0

hits:=0
// Scan rows
// Keep row order
for i:=0;i<2;i++ {
subtotal:=0
// Scan values
for j:=0;j<3;j++ {
value:=rows[i][j]*2
if(value>0){
subtotal+=value // positive
hits++
}else{
continue
}
value++
}
total+=subtotal
}
// Report score
return total+hits;
}
func score(rows [2][3]int) int {return Counter{2}.count(rows)}
```

```rust
struct Counter{scale:i32}
// Score rows
impl Counter {
fn count(&self,rows:[[i32;3];2])->i32{
let mut total=0;

let mut hits=0;
// Scan rows
// Keep row order
for i in 0..2 {
let mut subtotal=0;
// Scan values
for j in 0..3 {
let mut value=rows[i][j]*2;
if value>0{
subtotal+=value; // positive
hits+=1;
}else{
continue;
}
value+=1;
}
total+=subtotal;
}
// Report score
return total+hits;
}
// Reset score
fn reset(&mut self){self.scale=0;}
}
fn score(rows:[[i32;3];2])->i32{Counter{scale:2}.count(rows)}
```

```pyi
class Counter:
 # Score rows
 def count(self,rows:list[list[int]])->int: ...
 def reset(self)->None: ...
```

```python
def outer(rows):
 def inner(row):
  n=0
  for x in row:
   if x>0:
    n+=1
  return n
 return [inner(r) for r in rows]
```

```javascript typescript
function outer(rows){
function inner(row){
let n=0;
for(const x of row){
if(x>0){n++;}
}
return n;
}
return rows.map(inner);
}
```

```html svelte vue htm
<div class="results"><!-- Summary --><ul><li><b>Score</b></li><li>2</li></ul></div>
```

```astro
---
const rows=[1,2,3];
---
<section><!-- Summary --><ul>{rows.map(x=><li>{x}</li>)}</ul></section>
```

```xml
<rows><!-- Summary --><row><value id="1">2</value></row></rows>
```

```svg
<svg viewBox="0 0 12 12"><!-- Summary --><g><circle cx="3" cy="4" r="1"/></g></svg>
```

```css scss less
/* Summary */
@media screen and (min-width:600px){.score:hover{margin:0;color:red}}
```

```sql
-- Summary
SELECT r.id, SUM(r.value) AS total FROM (SELECT id,value FROM scores WHERE value>0) r GROUP BY r.id ORDER BY total DESC;
```

```json
{"rows":[{"id":1,"values":[1,2,3]},{"id":2,"values":[4,5,6]}]}
```

```jsonc
{
// Summary
"rows":[{"id":1,"values":[1,2,3]}]}
```

```yaml yml
# Summary
rows:
 - id:   1
   values: [1,2,3]
```
