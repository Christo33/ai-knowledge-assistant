const source = (label, text, vector) => ({ label, text, vector });
const docs = [
  source(
    'leave',
    'The staff leave policy grants vacation days.',
    [1, 0, 0, 0, 0, 0],
  ),
  source(
    'laptop',
    'Personnel may borrow a notebook computer from the equipment desk.',
    [0, 1, 0, 0, 0, 0],
  ),
  source(
    'identifier',
    'Incident runbook KB-42 covers restore steps.',
    [0, 0, 0.8, 0, 0.6, 0],
  ),
  source(
    'decoy',
    'Incident runbook KB-41 mentions ticket 42 and KB reports.',
    [0, 0, 1, 0, 0, 0],
  ),
  source(
    'office',
    'Office access policy covers badge entry.',
    [0, 0, 0, 1, 0, 0],
  ),
  source(
    'system',
    'System access policy covers temporary accounts.',
    [0, 0, 0, 0.8, 0.6, 0],
  ),
  source('travel', 'Rail travel reimbursement forms.', [0, 0, 0, 0, 1, 0]),
];

const queries = [
  {
    kind: 'keyword',
    text: 'vacation days',
    relevant: ['leave'],
    vector: [1, 0, 0, 0, 0, 0],
  },
  {
    kind: 'semantic',
    text: 'How can I get a laptop?',
    relevant: ['laptop'],
    vector: [0, 1, 0, 0, 0, 0],
  },
  {
    kind: 'identifier',
    text: 'KB-42',
    relevant: ['identifier'],
    vector: [0, 0, 1, 0, 0, 0],
  },
  {
    kind: 'ambiguous',
    text: 'access policy',
    relevant: ['office', 'system'],
    vector: [0, 0, 0, 1, 0, 0],
  },
  {
    kind: 'no-answer',
    text: 'unicorn license',
    relevant: [],
    vector: [0, 0, 0, 0, 0, 1],
  },
];

module.exports = { docs, queries };
