// Read the newest sign-in code of EMAIL from the backend's test mailbox into
// output.code. The app's request may still be on its way: wait up to 5 seconds.
// Use it after the first request of a new address.
var end = Date.now() + 5000;
var items = [];
while (items.length === 0 && Date.now() < end) {
  items = json(http.get(MAILBOX_URL + '?email=' + encodeURIComponent(EMAIL)).body).items;
}
if (items.length === 0) throw new Error('no sign-in code for ' + EMAIL);
output.code = items[0].code;
