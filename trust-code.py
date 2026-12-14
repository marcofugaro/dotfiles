# Marks ~/Code, each git repo up to three folders deep in it, and the current folder if it's inside ~/Code, as trusted
# for Claude in ~/.claude.json and for Codex in ~/.codex/config.toml, so both start in any of them without the trust
# question.
# For Claude a trusted folder covers the folders below it, except git repos, whose trust stops at their own root. Codex
# checks only the folder it starts in and its repo's root.
# It holds Claude Code's own lock on ~/.claude.json while writing, and leaves the file alone if it can't get it. In
# Codex's file it adds only the folders that aren't there, so a choice made in Codex stays.
import json, os, time

code = os.path.realpath(os.path.expanduser('~/Code'))
cwd = os.path.realpath(os.getcwd())


def replace(path, text, mode):
    temp = f'{path}.{os.getpid()}.tmp'
    with open(os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode), 'w') as f:
        f.write(text)
    os.replace(temp, path)


def trust_claude(folders):
    config_path = os.path.expanduser('~/.claude.json')
    lock = config_path + '.lock'
    if not os.path.exists(config_path):
        return
    for _ in range(30):
        try:
            os.mkdir(lock)
            break
        except FileExistsError:
            time.sleep(0.1)
    else:
        return
    try:
        with open(config_path) as f:
            config = json.load(f)
        projects = config.setdefault('projects', {})
        changed = False
        for folder in folders:
            project = projects.setdefault(folder, {})
            if project.get('hasTrustDialogAccepted') is not True:
                project['hasTrustDialogAccepted'] = True
                changed = True
        if changed:
            replace(config_path, json.dumps(config, indent=2, ensure_ascii=False), 0o600)
    finally:
        os.rmdir(lock)


def trust_codex(folders):
    config_path = os.path.expanduser('~/.codex/config.toml')
    if not os.path.isdir(os.path.dirname(config_path)):
        return
    try:
        import tomllib
    except ImportError:
        return
    try:
        with open(config_path) as f:
            text = f.read()
    except FileNotFoundError:
        text = ''
    try:
        projects = tomllib.loads(text).get('projects', {})
        missing = [folder for folder in folders if folder not in projects]
        if not missing:
            return
        tables = ''.join(f'\n[projects.{json.dumps(folder)}]\ntrust_level = "trusted"\n' for folder in missing)
        new = (text.rstrip('\n') + '\n' + tables) if text.strip() else tables.lstrip('\n')
        tomllib.loads(new)
    except tomllib.TOMLDecodeError:
        return
    mode = os.stat(config_path).st_mode & 0o777 if text else 0o644
    replace(config_path, new, mode)


if os.path.isdir(code):
    repos = []
    for root, dirs, files in os.walk(code):
        if '.git' in dirs or '.git' in files:
            repos.append(root)
        depth = root[len(code):].count(os.sep)
        dirs[:] = [] if depth >= 3 else [d for d in dirs if not d.startswith('.') and d != 'node_modules']
    here = [cwd] if cwd.startswith(code + os.sep) else []
    trust_claude(list(dict.fromkeys([code] + here + repos)))
    # Inside a repo, Codex goes by the repo's root
    outside_repos = [folder for folder in here if not any((folder + os.sep).startswith(repo + os.sep) for repo in repos)]
    trust_codex(list(dict.fromkeys([code] + outside_repos + repos)))
