/** Ready-to-send bodies for Swagger UI. The recipients work with the mock providers. */
export const notificationExamples = {
  email: {
    summary: 'Email',
    value: {
      channel: 'EMAIL',
      recipient: 'asha@example.com',
      subject: 'Your order has shipped',
      body: '<p>It arrives on Friday.</p>',
    },
  },
  sms: {
    summary: 'High-priority SMS',
    value: { channel: 'SMS', recipient: '+919812345678', body: 'Your code is 1234', priority: 'HIGH' },
  },
  push: {
    summary: 'Push with a data payload',
    value: {
      channel: 'PUSH',
      recipient: 'device-token-1234567890',
      subject: 'Order update',
      body: 'Your order has shipped',
      data: { orderId: '42' },
    },
  },
  held: {
    summary: 'Held until /send is called',
    value: {
      channel: 'EMAIL',
      recipient: 'asha@example.com',
      subject: 'Invoice',
      body: '<p>Attached.</p>',
      hold: true,
    },
  },
};

export const bulkExamples = {
  email: {
    summary: 'The same email to two people',
    value: {
      channel: 'EMAIL',
      subject: 'Maintenance tonight',
      body: '<p>We will be offline from 22:00 to 22:30.</p>',
      recipients: [{ recipient: 'asha@example.com' }, { recipient: 'ravi@example.com' }],
    },
  },
};
