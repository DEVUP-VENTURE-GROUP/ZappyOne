// Every test file, before config loads: blank the senders, payment gateways and the AI key from the developer's .env, so no test texts a real number, calls a real gateway or spends AI credit. Tests that need one set fake keys on config themselves.
for (const k of ['TWO_FACTOR_API_KEY', 'FAST2SMS_KEY', 'MSG91_AUTH_KEY', 'MSG91_SENDER_ID', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN',
  'CASHFREE_APP_ID', 'CASHFREE_SECRET_KEY', 'RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'RAZORPAY_WEBHOOK_SECRET', 'PAYMENT_GATEWAY',
  'OPENROUTER_API_KEY']) process.env[k] = '';
