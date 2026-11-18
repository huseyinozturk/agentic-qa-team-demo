// Set the payment service mode from a Maestro flow. Maestro's JavaScript is
// not Node: no fetch, no require; http.post exists inside runScript.
http.post(PAYMENT_URL + '/admin/mode', { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: MODE }) });
