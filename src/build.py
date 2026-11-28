src=open('app.html').read()
eng='\n'.join(open(f).read() for f in ['decoder.js','analysis.js','advisor.js','holo.js'])
assert '</script' not in eng
open('../index.html','w').write(src.replace('/*@@ENGINE@@*/',eng))
