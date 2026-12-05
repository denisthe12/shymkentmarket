"""Download two official loader scripts into a private local directory."""
import hashlib
import os
from pathlib import Path
import re
import sys
import urllib.request

os.umask(0o077)
if len(sys.argv)!=3:
    raise SystemExit('Usage: prepare-analytics-vendor-check.py PRIVATE_DIR ga|ym|both|off')
target=Path(sys.argv[1]).resolve(strict=True)
repo=Path(__file__).resolve().parents[2]
if not target.is_dir() or target.stat().st_mode & 0o077 or target.is_relative_to(repo):
    raise SystemExit('Use a private 0700 output directory outside Git')
mode=sys.argv[2]
if mode not in ('ga', 'ym', 'both', 'off'):
    raise SystemExit('Expected ga, ym, both or off')
dotenv=Path('/home/denis/tmp/.env').read_text() if mode!='off' else ''
keys={'NEXT_PUBLIC_GA_ID':r'G-[A-Z0-9]{6,20}','NEXT_PUBLIC_YANDEX_METRIKA_ID':r'[1-9][0-9]{0,11}'}
counters={}
for key, pattern in keys.items():
    if mode == 'off' or mode == 'ga' and key.endswith('METRIKA_ID') or mode == 'ym' and key.endswith('GA_ID'):
        counters[key]=''
        continue
    matches=re.findall(r'^[ \t]*(?:export[ \t]+)?'+key+r'[ \t]*=([^\r\n]*)',dotenv,re.M)
    if len(matches)!=1:
        raise SystemExit(f'{key}: expected one value')
    value=matches[0].strip()
    if value[:1] in ('"',"'") and value[-1:]==value[:1]:
        value=value[1:-1]
    if not re.fullmatch(pattern,value):
        raise SystemExit(f'{key}: format invalid')
    counters[key]=value

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self,*args,**kwargs):
        return None

opener=urllib.request.build_opener(NoRedirect())
url_by_file={'ga.js':'https://www.googletagmanager.com/gtag/js?id='+counters['NEXT_PUBLIC_GA_ID'],
             'ym.js':'https://mc.yandex.ru/metrika/tag.js'}
with (target/'counters').open('x') as output:
    output.writelines(f'{key}={value}\n' for key,value in counters.items())
for name, url in url_by_file.items():
    if mode == 'off' or mode == 'ga' and name == 'ym.js' or mode == 'ym' and name == 'ga.js':
        continue
    try:
        with opener.open(urllib.request.Request(url,headers={'User-Agent':'Mozilla/5.0','Cache-Control':'no-cache'}),timeout=20) as res:
            assert res.status==200 and res.headers.get_content_type() in ('text/javascript','application/javascript')
            body=res.read(2_000_001)
            assert 5000<len(body)<=2_000_000
    except Exception as error:
        raise SystemExit(f'{name}: {type(error).__name__}') from None
    with (target/name).open('xb') as output:
        output.write(body)
    print(f'{hashlib.sha256(body).hexdigest()}  {name}')
