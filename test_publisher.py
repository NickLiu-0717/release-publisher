import hashlib
import io
import json
import os
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase, mock
from zipfile import ZipFile

import publisher


DATABASE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'


class RedactedFailureTests(TestCase):
    def test_cloudflare_failure_reports_only_fixed_categories_and_numeric_codes(self):
        output = '\x1b[31mA request to /accounts/private-account/workers/scripts/private-script/assets-upload-session ' \
                 'failed with HTTP 403: Permission denied; key private-credential [code: 10000]\x1b[0m'
        self.assertEqual(publisher.redacted_worker_failure(output),
                         'Cloudflare codes: 10000; HTTP: 403; stage: permissions,assets,script.')
        self.assertEqual(publisher.redacted_worker_failure('private-token'),
                         'Cloudflare codes: unknown; HTTP: unknown; stage: unknown.')

    def test_wrapped_dashboard_error_reports_a_fixed_label(self):
        output = ('Error Occurred: Unable to fetch bindings, routes, or services metadata from the dashboard.\n'
                  'GET /accounts/private-account/workers/domains/records?service=private-service')
        self.assertEqual(publisher.redacted_worker_failure(output),
                         'Cloudflare codes: unknown; HTTP: unknown; stage: dashboard-metadata,worker-domains.')


def package(**extra):
    config = {'assets': {'directory': './public', 'binding': 'ASSETS', 'run_worker_first': ['/api/*']},
              'compatibility_date': '2026-01-01', 'compatibility_flags': [], 'keep_vars': True,
              'main': 'worker.js', 'name': 'example', 'triggers': {},
              'd1_databases': [{'binding': 'DB', 'database_id': DATABASE}]}
    config.update(extra)
    stream = io.BytesIO()
    with ZipFile(stream, 'w') as archive:
        for name in ['worker.js', 'public/index.html', 'public/boot.js']:
            archive.writestr(name, '// fixture')
        archive.writestr('wrangler.json', json.dumps(config))
    return stream.getvalue()


def digest(data):
    return 'sha256:' + hashlib.sha256(data).hexdigest()


def isolated_package(*, include_vars=True, **extra):
    config = {'name': 'example-ci', 'main': 'worker.js', 'compatibility_date': '2026-01-01',
              'assets': {'directory': './public', 'binding': 'ASSETS', 'run_worker_first': True},
              'workers_dev': False, 'preview_urls': False,
              'vars': {'OWNER_EMAIL': 'owner@example.test', 'APP_ORIGIN': 'https://worker.example.test',
                       'GOOGLE_CLIENT_ID': 'example-inactive-client'},
              'd1_databases': [{'binding': 'DB', 'database_name': 'example-ci',
                                'database_id': publisher.FIXTURE_DATABASE, 'migrations_dir': 'migrations'}]}
    if not include_vars:
        config.pop('vars')
    config.update(extra)
    stream = io.BytesIO()
    with ZipFile(stream, 'w') as archive:
        for name in ['worker.js', 'worker.mjs.map', 'public/index.html', 'public/app.mjs', 'public/sw.js']:
            archive.writestr(name, '// fixture')
        archive.writestr('public/manifest.webmanifest', json.dumps({'id': '/', 'start_url': '/', 'scope': '/'}))
        archive.writestr('wrangler.json', json.dumps(config))
    return stream.getvalue()


class PublisherTests(TestCase):
    def test_password_package_requires_private_asset_routing_and_install_identity(self):
        directory = self.directory
        worker = 'gnliu-password-vault'
        config = {'name': worker, 'main': 'worker.js', 'compatibility_date': '2026-11-20',
                  'workers_dev': True, 'preview_urls': False, 'keep_vars': True,
                  'assets': {'directory': './dist-worker', 'binding': 'ASSETS', 'run_worker_first': True,
                             'html_handling': 'none', 'not_found_handling': 'none'},
                  'vars': {'VAULT_HOST': worker + '.gnliu.workers.dev'}}
        build = 'a' * 16
        stream = io.BytesIO()
        with ZipFile(stream, 'w') as archive:
            archive.writestr('worker.js', 'export default {}')
            archive.writestr('wrangler.json', json.dumps(config))
            archive.writestr('dist-worker/index.html', f'<meta name="vault-build" content="{build}">"/icons/vault-180-{build}.png"')
            archive.writestr('dist-worker/manifest.webmanifest',
                             json.dumps({'id': '/', 'scope': '/', 'start_url': '/', 'display': 'standalone'}))
            archive.writestr('dist-worker/sw.js', '')
            for name in ('app.css', 'app.js', 'passkey.js', 'pwa-mode.js', 'storage.js', 'updates.js', 'vault.js'):
                archive.writestr(f'dist-worker/_app/{build}/{name}', '')
            for size in (180, 192, 512):
                archive.writestr(f'dist-worker/icons/vault-{size}.png', '')
                archive.writestr(f'dist-worker/icons/vault-{size}-{build}.png', '')
        data = stream.getvalue()
        publisher.unpack_verified(data, digest(data), directory, extended=True, asset_dir='dist-worker', password=True)
        publisher.check_password_worker(directory, worker)
        with self.assertRaisesRegex(publisher.Rejected, 'approved password Worker'):
            publisher.check_password_worker(directory, 'other')
        config['assets']['run_worker_first'] = False
        (directory / 'wrangler.json').write_text(json.dumps(config))
        with self.assertRaisesRegex(publisher.Rejected, 'deployment settings'):
            publisher.check_password_worker(directory, worker)
        config['assets']['run_worker_first'] = True
        (directory / 'wrangler.json').write_text(json.dumps(config))
        (directory / 'dist-worker' / '_routes.json').touch()
        with self.assertRaisesRegex(publisher.Rejected, 'Unexpected password Worker assets'):
            publisher.check_password_worker(directory, worker)

    def test_ledger_reuses_shared_environments_without_another_workers_token(self):
        workflow = (Path(__file__).parent / '.github/workflows/publish.yml').read_text(encoding='utf-8')
        production, validation = workflow.split('\n  isolated:', 1)
        self.assertIn('ledger) profile=ledger-worker-production; environment=spa-worker-production', production)
        self.assertNotIn('environment: ledger-worker-production', workflow)
        self.assertIn('environment: handoff-validation', validation)
        self.assertIn("inputs.ledger_worker && inputs.publish", production)
        self.assertIn('!inputs.publish', validation)
        self.assertIn("secrets.LEDGER_CLOUDFLARE_API_TOKEN || needs.select.outputs.profile != 'ledger-worker-production' && secrets.CLOUDFLARE_API_TOKEN", production)
        self.assertNotIn('CLOUDFLARE_API_TOKEN', validation)
        for job in (production, validation):
            self.assertIn('private-key: ${{ secrets.HANDOFF_APP_PRIVATE_KEY }}', job)

    def test_workflow_dispatch_maps_every_app_to_the_same_approval_step(self):
        workflow_directory = Path(__file__).parent / '.github/workflows'
        workflow = (workflow_directory / 'publish.yml').read_text(encoding='utf-8')
        selection, production = workflow.split('\n  publish:', 1)
        production = production.split('\n  isolated:', 1)[0]
        script = selection.split('        run: |\n', 1)[1].strip('\n')
        choices = {
            'fitness': ('production', 'production'),
            'calendar': ('bound-worker', 'bound-worker-production'),
            'split': ('routed-worker-production', 'routed-worker-production'),
            'fridge': ('spa-worker-production', 'spa-worker-production'),
            'ledger': ('ledger-worker-production', 'spa-worker-production'),
            'dtr': ('dtr-worker-production', 'bound-worker-production'),
            'password': ('password-worker-production', 'bound-worker-production'),
            'media-library': ('media-library-production', 'bound-worker-production'),
            'poe2': ('poe2-production', 'bound-worker-production'),
        }
        declared = selection.split('        options:\n', 1)[1].split('      source_run:', 1)[0]
        self.assertEqual({line.strip().removeprefix('- ') for line in declared.splitlines()},
                         {'legacy', *choices})
        self.assertNotIn('APPROVED_ARTIFACT_DIGEST', workflow)
        verify = production.split('name: Verify privately built artifact', 1)[1].split('      - if: inputs.publish', 1)[0]
        deploy = production.split('name: Deploy privately built artifact', 1)[1]
        self.assertIn("RECORD_ARTIFACT_APPROVAL: 'true'", verify)
        self.assertNotIn('CLOUDFLARE_API_TOKEN', verify)
        self.assertIn('APPROVED_ARTIFACT: ${{ steps.approval.outputs.artifact }}', deploy)
        self.assertIn("profile == 'dtr-worker-production' && secrets.DTR_CLOUDFLARE_API_TOKEN || needs.select.outputs.profile != 'dtr-worker-production' && (", deploy)
        self.assertIn("profile == 'password-worker-production' && secrets.PASSWORD_CLOUDFLARE_API_TOKEN || needs.select.outputs.profile != 'password-worker-production' && (", deploy)
        self.assertIn("profile == 'media-library-production' && secrets.MEDIA_LIBRARY_CLOUDFLARE_API_TOKEN || needs.select.outputs.profile != 'media-library-production' && (", deploy)
        self.assertIn("profile == 'poe2-production' && secrets.POE2_CLOUDFLARE_API_TOKEN ||", deploy)
        self.assertEqual(workflow.count('name: Deploy privately built artifact'), 1)
        self.assertEqual(workflow.count('      - name: Verify privately built artifact'), 1)
        for other in workflow_directory.iterdir():
            if other.name == 'publish.yml' or other.suffix not in {'.yml', '.yaml'}:
                continue
            content = other.read_text(encoding='utf-8')
            for name in ('CLOUDFLARE_API_TOKEN', 'bound-worker-production', 'routed-worker-production',
                         'spa-worker-production'):
                self.assertNotIn(name, content, f'{other.name} must use the shared publishing workflow')
            self.assertNotRegex(content, r'(?m)^\s*(?:environment:\s*|name:\s*)production\s*$',
                                f'{other.name} must use the shared publishing workflow')
        output = self.directory / 'selection'
        env = {**os.environ, **dict.fromkeys(('LEDGER', 'SPA', 'ROUTED', 'BOUND', 'ISOLATED'), 'false'),
               'GITHUB_OUTPUT': str(output)}
        for project, (profile, environment) in choices.items():
            with self.subTest(project=project):
                output.write_text('')
                subprocess.run(['bash', '-e', '-o', 'pipefail', '-c', script], check=True,
                               env={**env, 'PROJECT': project})
                self.assertEqual(output.read_text(), f'profile={profile}\nenvironment={environment}\nproject={project}\n')
        for overrides in ({'PROJECT': 'unknown'}, {'PROJECT': 'ledger', 'SPA': 'true'}):
            output.write_text('')
            result = subprocess.run(['bash', '-e', '-o', 'pipefail', '-c', script], env={**env, **overrides})
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(output.read_text(), '')

    def setUp(self):
        self.workspace = TemporaryDirectory()
        self.addCleanup(self.workspace.cleanup)
        self.directory = Path(self.workspace.name)
        self.run = {'id': 5, 'head_branch': 'main', 'path': '.github/workflows/release.yml',
                    'event': 'workflow_dispatch', 'status': 'completed', 'conclusion': 'success',
                    'run_attempt': 2, 'run_started_at': '2026-12-02T08:00:00Z',
                    'updated_at': '2026-12-02T08:04:00Z',
                    'repository': {'id': 100, 'private': True, 'full_name': 'example/private'},
                    'head_repository': {'id': 100}}
        self.jobs = {'jobs': [{'name': 'validate / verify', 'conclusion': 'success',
                               'steps': [{'name': 'Store verified handoff artifact', 'conclusion': 'success'},
                                         {'name': 'Store verified private dry-run artifact', 'conclusion': 'success'}]},
                              {'name': 'validate / seal', 'conclusion': 'success',
                               'steps': [{'name': 'Issue proof for the verified private archive', 'conclusion': 'success'}]}]}
        self.jobs['jobs'].extend({'name': f'validate / {name}', 'conclusion': 'success'} for name in ('plan', 'prepare'))
        stream = io.BytesIO()
        with ZipFile(stream, 'w') as archive:
            archive.writestr('proof.jwt', 'github-fixture.jwt.signature')
        self.proof = stream.getvalue()
        self.artifacts = {'artifacts': [{'id': 9, 'name': 'verified-handoff-5-2', 'expired': False,
                                         'digest': digest(package())},
                                        {'id': 8, 'name': 'handoff-proof-5-2', 'expired': False,
                                         'digest': digest(self.proof)}]}
        self.verified_proof = self.enterContext(mock.patch.object(publisher, 'verify_workflow_proof'))

    def select(self):
        return publisher.signed_handoff(self.read, lambda path: self.proof, self.verified_proof,
                                        'example/private', '5', 'main', 'fitness', 'production')

    def downloaded(self, path, data):
        return self.proof if '/artifacts/8/' in path else data

    def read(self, path):
        if '/jobs?' in path:
            return self.jobs
        if '/artifacts?' in path:
            return self.artifacts
        return self.run

    def test_only_exact_attempt_of_approved_run_is_selected(self):
        selected = self.select()
        self.assertEqual(selected['id'], 9)
        self.run['run_attempt'] = 3
        with self.assertRaisesRegex(publisher.Rejected, 'workflow proof is missing'):
            self.select()

    def test_spa_worker_requires_exact_target_bindings_and_routing(self):
        config = {
            'name': 'example', 'main': 'worker.js', 'compatibility_date': '2026-01-01',
            'compatibility_flags': ['nodejs_compat'], 'workers_dev': True,
            'preview_urls': False, 'keep_vars': True,
            'assets': {'directory': './dist', 'binding': 'ASSETS',
                       'run_worker_first': ['/api/*', '/auth/*'],
                       'html_handling': 'none', 'not_found_handling': 'single-page-application'},
            'triggers': {'crons': ['*/15 * * * *']},
            'd1_databases': [{'binding': 'DB', 'database_name': 'example-data', 'database_id': DATABASE}]
        }
        stream = io.BytesIO()
        with ZipFile(stream, 'w') as archive:
            for path in ('worker.js', 'dist/index.html', 'dist/app.mjs', 'dist/sw.js'):
                archive.writestr(path, '// fixture')
            archive.writestr('dist/manifest.webmanifest', json.dumps({'id': '/', 'start_url': '/', 'scope': '/'}))
            archive.writestr('wrangler.json', json.dumps(config))
        data = stream.getvalue()
        publisher.unpack_verified(data, digest(data), self.directory, extended=True, asset_dir='dist')
        publisher.check_spa_worker(self.directory, 'example', DATABASE, 'example-data')
        with self.assertRaisesRegex(publisher.Rejected, 'Unexpected Workers'):
            publisher.check_spa_worker(self.directory, 'other', DATABASE, 'example-data')
        with self.assertRaisesRegex(publisher.Rejected, 'Missing approved'):
            publisher.check_spa_worker(self.directory, 'example', publisher.FIXTURE_DATABASE, 'example-data')
        config['assets']['run_worker_first'] = ['/api/*']
        (self.directory / 'wrangler.json').write_text(json.dumps(config), encoding='utf-8')
        with self.assertRaisesRegex(publisher.Rejected, 'Unexpected Workers'):
            publisher.check_spa_worker(self.directory, 'example', DATABASE, 'example-data')

    def test_dtr_handoff_requires_existing_binding_and_production_assets(self):
        config = {
            'name': 'dtr-mobile', 'main': 'worker.js', 'compatibility_date': '2026-11-03',
            'compatibility_flags': ['nodejs_compat'], 'workers_dev': True, 'preview_urls': False,
            'keep_vars': True,
            'assets': {'directory': './dist', 'binding': 'ASSETS', 'run_worker_first': True,
                       'not_found_handling': '404-page'},
            'd1_databases': [{'binding': 'SYNC_DB', 'database_name': 'dtr-mobile-sync', 'database_id': DATABASE}],
        }
        stream = io.BytesIO()
        with ZipFile(stream, 'w') as archive:
            archive.writestr('wrangler.json', json.dumps(config))
            archive.writestr('worker.js', 'export default {};')
            archive.writestr('dist/index.html', '<meta name="apple-mobile-web-app-title" content="DTR"><link rel="apple-touch-icon" href="/apple-touch-icon.png?v=1">')
            archive.writestr('dist/apple-touch-icon.png', b'\x89PNG\r\n\x1a\n')
            for name in ('app.js', 'boot.js', 'drive-save.js', 'dtr-import.js', 'gmail-send.js'):
                archive.writestr(f'dist/{name}', '// sample asset')
        data = stream.getvalue()
        publisher.unpack_verified(data, digest(data), self.directory, extended=True, asset_dir='dist', dtr=True)
        publisher.check_dtr_worker(self.directory, 'dtr-mobile', DATABASE)
        with self.assertRaisesRegex(publisher.Rejected, 'Unexpected DTR deployment settings'):
            publisher.check_dtr_worker(self.directory, 'dtr-mobile', 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff')
        config['assets']['run_worker_first'] = False
        path = self.directory / 'wrangler.json'
        path.write_text(json.dumps(config))
        with self.assertRaisesRegex(publisher.Rejected, 'Unexpected DTR deployment settings'):
            publisher.check_dtr_worker(self.directory, 'dtr-mobile', DATABASE)
        config['assets']['run_worker_first'] = True
        path.write_text(json.dumps(config))
        (self.directory / 'dist/dtr-import.js').write_text('fixture-picker-key')
        with self.assertRaisesRegex(publisher.Rejected, 'Synthetic settings'):
            publisher.check_dtr_worker(self.directory, 'dtr-mobile', DATABASE)

    def test_ledger_handoff_rejects_changed_bindings_and_schedule(self):
        config = {
            'name': 'ledger', 'main': 'worker.js', 'compatibility_date': '2026-11-03',
            'workers_dev': True, 'preview_urls': False, 'keep_vars': True,
            'assets': {'directory': './dist', 'binding': 'ASSETS', 'run_worker_first': True,
                       'not_found_handling': 'single-page-application', 'html_handling': 'none'},
            'd1_databases': [{'binding': 'AI_USAGE', 'database_name': 'daily-ledger-db', 'database_id': DATABASE}],
            'services': [{'binding': 'SPLIT', 'service': 'together-split', 'entrypoint': 'SplitBridge'}],
            'triggers': {'crons': ['*/5 * * * *']}
        }
        stream = io.BytesIO()
        with ZipFile(stream, 'w') as archive:
            for path in ('worker.js', 'dist/index.html', 'dist/sw.js', 'dist/assets/index-fixture.js',
                         'dist/apple-touch-icon.png'):
                archive.writestr(path, '// fixture')
            archive.writestr('dist/manifest.webmanifest', json.dumps({'start_url': '/', 'scope': '/'}))
            archive.writestr('wrangler.json', json.dumps(config))
        data = stream.getvalue()
        publisher.unpack_verified(data, digest(data), self.directory, extended=True, asset_dir='dist', ledger=True)
        publisher.check_ledger_worker(self.directory, 'ledger', DATABASE)
        with self.assertRaisesRegex(publisher.Rejected, 'Missing approved Ledger'):
            publisher.check_ledger_worker(self.directory, 'ledger-ci', DATABASE)
        with self.assertRaisesRegex(publisher.Rejected, 'Unexpected Ledger'):
            publisher.check_ledger_worker(self.directory, 'ledger', 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff')
        for changed in ({'services': []}, {'vars': {'OWNER_EMAIL': 'fixture@example.test'}},
                        {'triggers': {'crons': ['*/15 * * * *']}}):
            with self.subTest(changed=changed):
                (self.directory / 'wrangler.json').write_text(json.dumps(config | changed), encoding='utf-8')
                with self.assertRaisesRegex(publisher.Rejected, 'Unexpected Ledger'):
                    publisher.check_ledger_worker(self.directory, 'ledger', DATABASE)

    def test_rejects_wrong_controller_branch_and_skipped_validation(self):
        with mock.patch.dict(self.run, head_branch='unexpected'):
            with self.assertRaisesRegex(publisher.Rejected, 'outside the approved controller'):
                self.select()
        self.jobs['jobs'][0]['steps'][0]['conclusion'] = 'skipped'
        with self.assertRaisesRegex(publisher.Rejected, 'verification did not store'):
            self.select()

    def test_completed_run_must_include_successful_plan_and_prepare(self):
        for name in ('plan', 'prepare'):
            job = next(job for job in self.jobs['jobs'] if job['name'] == f'validate / {name}')
            with self.subTest(job=name), mock.patch.dict(job, conclusion='skipped'):
                with self.assertRaisesRegex(publisher.Rejected, f'Source {name} job did not succeed'):
                    self.select()

    def test_rejects_changed_archive_and_parent_paths(self):
        with self.assertRaisesRegex(publisher.Rejected, 'digest differs'):
            publisher.unpack_verified(package(), 'sha256:' + '0' * 64, self.directory)
        stream = io.BytesIO()
        with ZipFile(stream, 'w') as archive:
            archive.writestr('public/../outside', 'fixture')
        data = stream.getvalue()
        with self.assertRaisesRegex(publisher.Rejected, 'Unexpected artifact entry'):
            publisher.unpack_verified(data, digest(data), self.directory)

    def test_checks_exact_worker_and_database(self):
        data = package()
        publisher.unpack_verified(data, digest(data), self.directory)
        publisher.check_worker(self.directory, 'example', DATABASE)
        with self.assertRaisesRegex(publisher.Rejected, 'Worker target'):
            publisher.check_worker(self.directory, 'different', DATABASE)
        with self.assertRaisesRegex(publisher.Rejected, 'D1 binding'):
            publisher.check_worker(self.directory, 'example', 'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee')

    def test_operational_entry_hands_same_worker_to_uploader_only_after_verification(self):
        data = package()
        env = {'HANDOFF_ACTIONS_READ': 'source-fixture', 'SOURCE_REPOSITORY': 'example/private',
               'RELEASE_PROJECT': 'fitness', 'SOURCE_RUN_ID': '5', 'WORKER_NAME': 'example',
               'WORKER_DATABASE_ID': DATABASE, 'PATH': 'fixture', 'WRANGLER_BIN': '/test/wrangler.js',
               'CLOUDFLARE_ACCOUNT_ID': 'account-fixture', 'CLOUDFLARE_API_TOKEN': 'upload-fixture'}

        def fetch(path, token, download=False, limit=publisher.MAX_ARCHIVE):
            self.assertEqual(token, 'source-fixture')
            return self.downloaded(path, data) if download else self.read(path)

        def upload(args, cwd, env, **options):
            self.assertIn('--no-bundle', args)
            self.assertEqual((cwd / 'worker.js').read_text(), '// fixture')
            self.assertNotIn('HANDOFF_ACTIONS_READ', env)
            self.assertEqual(env['CLOUDFLARE_API_TOKEN'], 'upload-fixture')
            return mock.Mock(returncode=0)

        with mock.patch.dict(os.environ, env, clear=True), mock.patch.object(publisher, 'github', side_effect=fetch), \
                mock.patch.object(publisher.subprocess, 'run', side_effect=upload) as uploader:
            output = self.directory / 'approval'
            with mock.patch.dict(os.environ, {'RECORD_ARTIFACT_APPROVAL': 'true', 'GITHUB_OUTPUT': str(output)}):
                publisher.run()
            uploader.assert_not_called()
            os.environ['PUBLISH'] = 'true'
            os.environ['APPROVED_ARTIFACT'] = output.read_text().strip().removeprefix('artifact=')
            self.assertEqual(os.environ['APPROVED_ARTIFACT'], f'9:{digest(data)}')
            publisher.run()
            uploader.assert_called_once()
            self.artifacts['artifacts'][0]['id'] = 10
            with self.assertRaisesRegex(publisher.Rejected, 'approved ID and digest'):
                publisher.run()
            self.artifacts['artifacts'][0]['id'] = 9
            data = package(name='wrong-worker')
            with self.assertRaisesRegex(publisher.Rejected, 'archive digest differs'):
                publisher.run()
            self.artifacts['artifacts'][0]['digest'] = digest(data)
            with self.assertRaisesRegex(publisher.Rejected, 'approved ID and digest'):
                publisher.run()
            os.environ['APPROVED_ARTIFACT'] = f'9:{digest(data)}'
            with self.assertRaisesRegex(publisher.Rejected, 'Worker target'):
                publisher.run()
            uploader.assert_called_once()

    def test_isolated_worker_uses_its_own_branch_archive_limit_and_settings(self):
        data = isolated_package()
        self.run['head_branch'] = 'example-isolation'
        self.artifacts['artifacts'][0]['digest'] = digest(data)
        self.artifacts['artifacts'][0]['name'] = 'verified-calendar-dry-run-5-2'
        env = {'HANDOFF_PROFILE': 'isolated', 'HANDOFF_ACTIONS_READ': 'source-fixture',
               'SOURCE_REPOSITORY': 'example/private', 'RELEASE_PROJECT': 'calendar',
               'HANDOFF_MODE': 'fixture', 'SOURCE_RUN_ID': '5'}

        def fetch(path, token, download=False, limit=publisher.MAX_ARCHIVE):
            if download:
                self.assertEqual(limit, 32768 if '/artifacts/8/' in path else 32 * 1024 * 1024)
                return self.downloaded(path, data)
            return self.read(path)

        with mock.patch.dict(os.environ, env, clear=True), mock.patch.object(publisher, 'github', side_effect=fetch), \
                mock.patch.object(publisher.subprocess, 'run') as uploader:
            publisher.run()
            os.environ['PUBLISH'] = 'true'
            with self.assertRaisesRegex(publisher.Rejected, 'cannot deploy'):
                publisher.run()
            os.environ['PUBLISH'] = 'false'
            os.environ['HANDOFF_MODE'] = 'production'
            with self.assertRaisesRegex(publisher.Rejected, 'outside the approved controller'):
                publisher.run()
            uploader.assert_not_called()

    def test_isolated_worker_rejects_production_configuration_and_oversize_archives(self):
        data = isolated_package(workers_dev=True)
        publisher.unpack_verified(data, digest(data), self.directory, extended=True)
        with self.assertRaisesRegex(publisher.Rejected, 'Unexpected isolated Worker'):
            publisher.check_isolated_worker(self.directory, 'example-ci', publisher.FIXTURE_DATABASE)
        with mock.patch.object(publisher, 'MAX_ISOLATED_ARCHIVE', len(data) - 1):
            with self.assertRaisesRegex(publisher.Rejected, 'archive is too large'):
                publisher.unpack_verified(data, digest(data), self.directory, extended=True)

    def test_bound_worker_checks_existing_binding_and_preserves_vars_before_upload(self):
        fixture = isolated_package()
        with ZipFile(io.BytesIO(fixture)) as original:
            config = json.loads(original.read('wrangler.json'))
            del config['vars']
            config.update(name='example', workers_dev=True, keep_vars=True)
            config['d1_databases'][0].update(database_name='example', database_id=DATABASE)
            stream = io.BytesIO()
            with ZipFile(stream, 'w') as archive:
                for member in original.namelist():
                    archive.writestr(member, json.dumps(config) if member == 'wrangler.json' else original.read(member))
        data = stream.getvalue()
        self.artifacts['artifacts'][0]['digest'] = digest(data)
        env = {'HANDOFF_PROFILE': 'bound-worker', 'HANDOFF_ACTIONS_READ': 'source-fixture',
               'SOURCE_REPOSITORY': 'example/private', 'RELEASE_PROJECT': 'calendar', 'SOURCE_RUN_ID': '5',
               'WORKER_NAME': 'example', 'WORKER_DATABASE_ID': DATABASE, 'PATH': 'fixture',
               'WRANGLER_BIN': '/test/wrangler.js', 'CLOUDFLARE_ACCOUNT_ID': 'account-fixture',
               'CLOUDFLARE_API_TOKEN': 'upload-fixture'}

        def fetch(path, token, download=False, limit=publisher.MAX_ARCHIVE):
            return self.downloaded(path, data) if download else self.read(path)

        def upload(args, cwd, **options):
            self.assertIn('--no-bundle', args)
            self.assertEqual(json.loads((cwd / 'wrangler.json').read_text()), config)
            return mock.Mock(returncode=0)

        with mock.patch.dict(os.environ, env, clear=True), mock.patch.object(publisher, 'github', side_effect=fetch), \
                mock.patch.object(publisher.subprocess, 'run', side_effect=upload) as uploader:
            publisher.run()
            uploader.assert_not_called()
            os.environ['PUBLISH'] = 'true'
            os.environ['APPROVED_ARTIFACT'] = f'9:{digest(data)}'
            publisher.run()
            uploader.assert_called_once()
            os.environ['WORKER_DATABASE_ID'] = 'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee'
            with self.assertRaisesRegex(publisher.Rejected, 'Unexpected production Worker'):
                publisher.run()
            uploader.assert_called_once()

    def test_routed_worker_preserves_routes_and_rejects_a_different_service(self):
        config = {
            'name': 'example', 'main': 'worker.js', 'compatibility_date': '2026-01-01',
            'assets': {'directory': './public', 'binding': 'ASSETS',
                       'run_worker_first': ['/', '/api/*', '/auth/*'],
                       'html_handling': 'none', 'not_found_handling': 'none'},
            'workers_dev': True, 'preview_urls': False, 'keep_vars': True,
            'd1_databases': [{'binding': 'DB', 'database_name': 'example', 'database_id': DATABASE,
                              'migrations_dir': 'migrations'}],
            'services': [{'binding': 'LEDGER', 'service': 'linked-worker', 'entrypoint': 'LinkedBridge'}]
        }
        data = isolated_package(include_vars=False, **config)
        publisher.unpack_verified(data, digest(data), self.directory, extended=True)
        publisher.check_bound_worker(self.directory, 'example', DATABASE, 'linked-worker', 'LinkedBridge')
        with self.assertRaisesRegex(publisher.Rejected, 'target or bindings'):
            publisher.check_bound_worker(self.directory, 'example', DATABASE, 'other-worker', 'LinkedBridge')

    def test_routed_validation_rejects_publish_before_accessing_credentials(self):
        with mock.patch.dict(os.environ, {'HANDOFF_PROFILE': 'routed-worker', 'PUBLISH': 'true'}, clear=True):
            with self.assertRaisesRegex(publisher.Rejected, 'Validation-only handoff cannot deploy'):
                publisher.run()

    def test_production_profiles_pin_the_independently_verified_archive(self):
        env = {
            'HANDOFF_PROFILE': 'routed-worker-production', 'PUBLISH': 'true',
            'HANDOFF_ACTIONS_READ': 'source-fixture', 'SOURCE_REPOSITORY': 'example/private',
            'RELEASE_PROJECT': 'split', 'SOURCE_RUN_ID': '5',
        }
        for profile in ('production', 'bound-worker', 'routed-worker-production',
                        'spa-worker-production', 'ledger-worker-production', 'dtr-worker-production', 'poe2-production'):
            env['HANDOFF_PROFILE'] = profile
            with self.subTest(profile=profile), mock.patch.dict(os.environ, env, clear=True), \
                    mock.patch.object(publisher, 'github', side_effect=lambda path, token, download=False, limit=0:
                                      self.proof if download else self.read(path)), \
                    mock.patch.object(publisher.subprocess, 'run') as uploader:
                with self.assertRaisesRegex(publisher.Rejected, 'approved ID and digest'):
                    publisher.run()
                uploader.assert_not_called()

    def test_poe2_publishes_only_the_verified_package_and_preserves_private_asset_routing(self):
        worker = 'poe2-planner'
        config = {'name': worker, 'main': 'worker.js', 'compatibility_date': '2026-11-30',
                  'workers_dev': True, 'preview_urls': False, 'keep_vars': True,
                  'assets': {'directory': './public', 'binding': 'ASSETS', 'run_worker_first': True,
                             'html_handling': 'none', 'not_found_handling': 'none'},
                  'vars': {'APP_ORIGIN': 'https://poe2-planner.gnliu.workers.dev'},
                  'd1_databases': [{'binding': 'DB', 'database_name': worker, 'database_id': DATABASE}]}
        stream = io.BytesIO()
        with ZipFile(stream, 'w') as archive:
            archive.writestr('wrangler.json', json.dumps(config))
            archive.writestr('worker.js', 'verified worker')
            for name in ('index.html', 'sw.js', 'planner-192.png', 'planner-512.png', 'planner.svg'):
                archive.writestr('public/' + name, 'fixture')
            archive.writestr('public/manifest.webmanifest',
                             json.dumps({'id': './', 'start_url': './', 'scope': './', 'display': 'standalone'}))
        data = stream.getvalue()
        self.artifacts['artifacts'][0]['digest'] = digest(data)
        env = {'HANDOFF_PROFILE': 'poe2-production', 'HANDOFF_ACTIONS_READ': 'read-only-fixture',
               'SOURCE_REPOSITORY': 'example/private', 'RELEASE_PROJECT': 'poe2',
               'SOURCE_RUN_ID': '5', 'WORKER_NAME': worker,
               'WORKER_DATABASE_ID': DATABASE, 'PATH': 'fixture', 'WRANGLER_BIN': '/test/wrangler.js',
               'CLOUDFLARE_ACCOUNT_ID': 'account-fixture', 'CLOUDFLARE_API_TOKEN': 'upload-fixture',
               'POE2_GOOGLE_CLIENT_ID': 'client-fixture', 'POE2_GOOGLE_CLIENT_SECRET': 'secret-fixture',
               'POE2_OWNER_EMAIL': 'owner@example.test', 'POE2_SESSION_SECRET': 's' * 48}

        def fetch(path, token, download=False, limit=publisher.MAX_ARCHIVE):
            return self.downloaded(path, data) if download else self.read(path)

        def upload(args, cwd, **options):
            self.assertEqual((cwd / 'worker.js').read_text(), 'verified worker')
            self.assertEqual(json.loads((cwd / 'wrangler.json').read_text()), config)
            secrets = json.loads(Path(args[args.index('--secrets-file') + 1]).read_text())
            self.assertEqual(secrets['GOOGLE_CLIENT_SECRET'], 'secret-fixture')
            self.assertIn('--no-bundle', args)
            return mock.Mock(returncode=0)

        with mock.patch.dict(os.environ, env, clear=True), mock.patch.object(publisher, 'github', side_effect=fetch), \
                mock.patch.object(publisher.subprocess, 'run', side_effect=upload) as uploader:
            publisher.run()
            uploader.assert_not_called()
            os.environ.update(PUBLISH='true', APPROVED_ARTIFACT=f'9:{digest(data)}')
            publisher.run()
            uploader.assert_called_once()
            os.environ['WORKER_DATABASE_ID'] = publisher.FIXTURE_DATABASE
            with self.assertRaisesRegex(publisher.Rejected, 'deployment settings'):
                publisher.run()
            uploader.assert_called_once()
