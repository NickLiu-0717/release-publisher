import hashlib
import io
import unittest
import zipfile

import publisher


class SignedHandoffTests(unittest.TestCase):
    def setUp(self):
        self.repo = 'example/private'
        self.path = f'/repos/{self.repo}/actions/runs/555'
        self.run = {'id': 555, 'head_branch': 'main', 'path': '.github/workflows/release.yml',
                    'event': 'workflow_dispatch', 'status': 'completed', 'conclusion': 'success',
                    'run_attempt': 2, 'run_started_at': '2026-12-02T08:00:00Z',
                    'updated_at': '2026-12-02T08:04:00Z',
                    'repository': {'id': 100, 'private': True, 'full_name': self.repo},
                    'head_repository': {'id': 100}}
        proof = self.archive('proof.jwt', 'synthetic.jwt.value')
        self.artifact = {'id': 41, 'name': 'verified-handoff-555-2', 'expired': False,
                         'digest': 'sha256:' + 'a' * 64}
        self.proof = {'id': 42, 'name': 'handoff-proof-555-2', 'expired': False,
                      'digest': 'sha256:' + hashlib.sha256(proof).hexdigest()}
        self.artifacts = [self.artifact, self.proof]
        self.proof_data = proof
        self.verifications = []
        self.jobs = [{'name': f'validate / {name}', 'conclusion': 'success', 'steps': []}
                     for name in ('plan', 'prepare', 'verify', 'seal')]
        self.jobs[2]['steps'] = [{'name': 'Store verified handoff artifact', 'conclusion': 'success'},
                                 {'name': 'Store verified private dry-run artifact', 'conclusion': 'success'}]
        self.jobs[3]['steps'] = [{'name': 'Issue proof for the verified private archive', 'conclusion': 'success'}]

    @staticmethod
    def archive(name, value):
        data = io.BytesIO()
        with zipfile.ZipFile(data, 'w') as archive:
            archive.writestr(name, value)
        return data.getvalue()

    def select(self, project='fitness', mode='production'):
        def read(path):
            if path == self.path:
                return self.run
            if path == self.path + '/artifacts?per_page=100':
                return {'artifacts': self.artifacts, 'total_count': len(self.artifacts)}
            if path == self.path + '/attempts/2/jobs?per_page=100':
                return {'jobs': self.jobs}
            self.fail('Unexpected metadata request')

        def download(path):
            self.assertEqual(path, f'/repos/{self.repo}/actions/artifacts/42/zip')
            return self.proof_data

        def verify(token, expected):
            self.assertEqual(token, 'synthetic.jwt.value')
            self.verifications.append(expected)

        return publisher.signed_handoff(read, download, verify, self.repo, '555', 'main', project, mode)

    def test_controller_revisions_share_identity_policy(self):
        for revision in ('a' * 40, 'b' * 40):
            self.run['head_sha'] = revision
            self.assertIs(self.select(), self.artifact)
        self.assertEqual(self.verifications[0], self.verifications[1])
        self.assertEqual(self.verifications[0]['digest'], self.artifact['digest'])

    def test_old_attempt_is_not_an_accepted_proof(self):
        self.proof['name'] = 'handoff-proof-555-1'
        with self.assertRaisesRegex(publisher.Rejected, 'workflow proof is missing'):
            self.select()
        self.assertEqual(self.verifications, [])

    def test_changed_proof_or_duplicate_archive_stop_before_verification(self):
        original = self.proof_data
        self.proof_data = self.archive('proof.jwt', 'fake.jwt.value')
        with self.assertRaises(publisher.Rejected):
            self.select()
        self.proof_data = original
        self.artifacts.append(dict(self.artifact, id=43))
        with self.assertRaises(publisher.Rejected):
            self.select()
        self.assertEqual(self.verifications, [])

    def test_fixture_uses_its_own_archive(self):
        self.artifact['name'] = 'verified-fitness-dry-run-555-2'
        self.assertIs(self.select(mode='fixture'), self.artifact)
        with self.assertRaises(publisher.Rejected):
            self.select()
        self.assertEqual(self.verifications[0]['mode'], 'fixture')

    def test_unsigned_fork_is_rejected(self):
        self.run['head_repository']['id'] = 101
        with self.assertRaises(publisher.Rejected):
            self.select()
        self.assertEqual(self.verifications, [])
