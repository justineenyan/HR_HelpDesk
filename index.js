require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { App } = require('@slack/bolt');

const app = new App({
  token: process.env.SLACK_BOT_TOKEN,
  appToken: process.env.SLACK_APP_TOKEN,
  socketMode: true,
});

const DB_FILE = path.join(__dirname, 'tickets.json');

function loadTickets() {
  try {
    return JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  } catch (err) {
    return []; 
  }
}

function saveTickets(tickets) {
  fs.writeFileSync(DB_FILE, JSON.stringify(tickets, null, 2));
}

function nextTicketId(tickets) {
  const n = tickets.length + 1;
  return 'HR-' + String(n).padStart(3, '0');
}

// Message layout for a ticket
function ticketBlocks(ticket) {
  const resolved = ticket.status === 'resolved';
  const blocks = [
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `*${ticket.id}* | ${ticket.category} | Urgency: *${ticket.urgency}*\n` +
              `Requested by <@${ticket.userId}>\n>${ticket.description}`,
      },
    },
    {
      type: 'context',
      elements: [
        {
          type: 'mrkdwn',
          text: resolved
            ? `:white_check_mark: Resolved by <@${ticket.resolvedBy}>`
            : ':hourglass_flowing_sand: Open',
        },
      ],
    },
  ];
  if (!resolved) {
    blocks.push({
      type: 'actions',
      elements: [
        {
          type: 'button',
          action_id: 'resolve_ticket',
          text: { type: 'plain_text', text: 'Mark resolved' },
          style: 'primary',
          value: ticket.id,
        },
      ],
    });
  }
  return blocks;
}

// ---- 1) /hr-help opens a request form ----
app.command('/hr-help', async ({ ack, body, client, respond }) => {
  const ackPromise = ack();
  try {
    
    await client.views.open({
      trigger_id: body.trigger_id,
      view: {
        type: 'modal',
        callback_id: 'hr_help_modal',
        title: { type: 'plain_text', text: 'HR Systems Help' },
        submit: { type: 'plain_text', text: 'Submit' },
        close: { type: 'plain_text', text: 'Cancel' },
        blocks: [
          {
            type: 'input',
            block_id: 'category_block',
            label: { type: 'plain_text', text: 'What do you need help with?' },
            element: {
              type: 'static_select',
              action_id: 'category_input',
              options: [
                'Access or login',
                'Data correction',
                'Report request',
                'Training or guide',
                'Other',
              ].map((t) => ({ text: { type: 'plain_text', text: t }, value: t })),
            },
          },
          {
            type: 'input',
            block_id: 'description_block',
            label: { type: 'plain_text', text: 'Describe the issue' },
            element: { type: 'plain_text_input', action_id: 'description_input', multiline: true },
          },
          {
            type: 'input',
            block_id: 'urgency_block',
            label: { type: 'plain_text', text: 'Urgency' },
            element: {
              type: 'radio_buttons',
              action_id: 'urgency_input',
              options: ['Low', 'Medium', 'High'].map((t) => ({
                text: { type: 'plain_text', text: t },
                value: t,
              })),
            },
          },
        ],
      },
    });
  } catch (err) {
    if (err?.data?.error === 'expired_trigger_id') {
      console.warn('Ignored /hr-help with expired trigger_id (likely queued while offline or slow network).');
      await respond({
        response_type: 'ephemeral',
        text: 'That `/hr-help` request timed out before the form could open. Please run `/hr-help` again.',
      }).catch(() => {});
      return;
    }
    throw err;
  } finally {
    await ackPromise;
  }
});

// ---- 2) Form submitted: save the ticket and post it to the HR channel ----
app.view('hr_help_modal', async ({ ack, body, view, client }) => {
  await ack();
  const v = view.state.values;
  const tickets = loadTickets();

  const ticket = {
    id: nextTicketId(tickets),
    userId: body.user.id,
    category: v.category_block.category_input.selected_option.value,
    description: v.description_block.description_input.value,
    urgency: v.urgency_block.urgency_input.selected_option.value,
    status: 'open',
    createdAt: new Date().toISOString(),
  };

  const posted = await client.chat.postMessage({
    channel: process.env.HR_CHANNEL_ID,
    text: `New HR systems request ${ticket.id}`,
    blocks: ticketBlocks(ticket),
  });
  ticket.channelId = posted.channel;
  ticket.messageTs = posted.ts;

  tickets.push(ticket);
  saveTickets(tickets);

  await client.chat.postMessage({
    channel: ticket.userId,
    text: `Thanks, your request *${ticket.id}* has been logged. The HR systems team will follow up here.`,
  });
});

// ---- 3) "Mark resolved" button: update the ticket and tell the requester ----
app.action('resolve_ticket', async ({ ack, body, action, client }) => {
  await ack();
  const tickets = loadTickets();
  const ticket = tickets.find((t) => t.id === action.value);
  if (!ticket || ticket.status === 'resolved') return;

  ticket.status = 'resolved';
  ticket.resolvedBy = body.user.id;
  ticket.resolvedAt = new Date().toISOString();
  saveTickets(tickets);

  await client.chat.update({
    channel: ticket.channelId,
    ts: ticket.messageTs,
    text: `HR systems request ${ticket.id} resolved`,
    blocks: ticketBlocks(ticket),
  });

  await client.chat.postMessage({
    channel: ticket.userId,
    text: `Your request *${ticket.id}* has been marked resolved by <@${ticket.resolvedBy}>.`,
  });
});

// ---- 4) /hr-tickets lists open tickets, with a simple summary ----
app.command('/hr-tickets', async ({ ack, respond }) => {
  await ack();
  const tickets = loadTickets();
  const open = tickets.filter((t) => t.status === 'open');
  const resolved = tickets.length - open.length;

  if (open.length === 0) {
    await respond({ response_type: 'ephemeral', text: `No open tickets. ${resolved} resolved so far.` });
    return;
  }
  const lines = open.map((t) => `• *${t.id}* (${t.urgency}) ${t.category}: <@${t.userId}>`);
  await respond({
    response_type: 'ephemeral',
    text: `*Open tickets: ${open.length}* | Resolved: ${resolved}\n` + lines.join('\n'),
  });
});

(async () => {
  await app.start();
  console.log('HR help desk bot is running');
})();
