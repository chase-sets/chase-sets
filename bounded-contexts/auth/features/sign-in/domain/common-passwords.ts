/**
 * Words and phrases nobody may use as their whole password, whatever its case and whatever digits,
 * spaces or symbols stand around or between them. They were picked from the UK NCSC's list of the
 * 100,000 passwords leaked most often, plus our own name and the games we sell.
 */
export const COMMON_PASSWORD_WORDS: ReadonlySet<string> = new Set(
  `
  admin administrator default defaultpassword hello iloveyou letmein linkedin linkedinpassword login love monkey
  mypassword newpassword pass passwd password passwort playstation root secret superman sunshine temppassword test
  thisismypassword trustno user welcome dragon master football baseball princess shadow michael
  chasesets chasesetspassword mychasesets pokemon pokemoncards tradingcards yugioh onepiece lorcana magicthegathering
  charizard pikachu
  alhamdulillah allahisgreat architecture arquitectura assassinscreed avengedsevenfold avrillavigne backstreetboys
  barcelona basketball battlefield biochemistry biotechnology blackandwhite blackpanther blacksabbath britneyspears
  butterfinger butterfly butterscotch californication changeme charliebrown cheekymonkey cheerleading cheeseburger
  chesterfield chocolate christian christopher communication confidential construction cookiemonster cosmopolitan
  counterstrike cristianoronaldo crosscountry dallascowboys dancingqueen davidbeckham determination devilmaycry
  dragonballgt dragonballz dragonmaster dragonslayer dreamcatcher dreamtheater edwardcullen elizabeth elvispresley
  encyclopedia entertainment fallenangel fenerbahce fernandotorres finalfantasy foreveralone foreveryoung frankenstein
  friendsever friendsforever fuckfuckfuck fuckthisshit fucktheworld fuckyoubitch galatasaray goodcharlotte grandchildren
  greenlantern gtasanandreas hakunamatata hannahmontana happybirthday happynewyear harleydavidson harrypotter
  hastalavista haveaniceday heartbreaker hellogoodbye hellokitty homersimpson homesweethome ichliebedich ihatethisgame
  iloveyoubaby iloveyouever iloveyousomuch ilovemyfamily ilovemymother ilovethisgame independence indianajones
  ingodwetrust international internazionale iseedeadpeople jacksonville jamesbond jesuschrist jesuslovesme jonasbrothers
  justinbieber kindergarten kingdomhearts kobebryant lavidaesbella leavemealone lebronjames livelaughlove liverpool
  lordoftherings loveandpeace louisvuitton manchester manchesterunited marilynmanson mediterraneo memyselfandi
  mercedesbenz metallica michaeljackson michelangelo minecraft misericordia modernwarfare mortalkombat motherfucker
  mychemicalromance mynameiskhan mypassphrase narutouzumaki needforspeed neversaynever nightcrawler onedirection
  optimusprime orlandobloom peaceandlove peanutbutter philadelphia powerrangers praisethelord prettyinpink professional
  punksnotdead relationship residentevil riodejaneiro rollercoaster rollingstones sanfrancisco satisfaction schmetterling
  sexonthebeach shootingstar showmethemoney silversurfer skateboarding snowboarding sonnenschein sonyericsson spiderman
  splintercell spongebob starwars stratocaster stratovarius strawberries streetfighter supernatural systemofadown
  tequieromucho thelordisgood thereisnospoon thunderstorm tinkerbell tobeornottobe transformers unitedkingdom
  unitedstates universitario uzumakinaruto valentinorossi venividicivi venividivici warhammer whosyourdaddy whysoserious
  windowsvista winniethepooh worldofwarcraft wrestlemania
  `
    .trim()
    .split(/\s+/u),
);
