import { expect, it } from "vitest";
import { VoiceTranscript } from "./openai-transcript";

// A real call with a made-up talk: when each piece arrived after the start, who spoke, the piece, and its place on the session clock.
const PIECES: [number, "user" | "voice" | "handover", string, number, number?][] = [
  [1527,"user"," I",600,800], [1715,"user"," want to",800,1000], [1888,"user"," tell",1000,1200], [2089,"user"," you",1200,1400],
  [2269,"user"," about",1400,1600], [2474,"user"," the",1600,1800], [2679,"user"," plan",1800,2000], [2783,"user"," for the",2000,2200],
  [3434,"user"," community",2600,2800], [3647,"user"," garden",2800,3000], [3778,"user"," this",3000,3200], [4174,"user"," spring.",3400,3600],
  [4968,"user"," First",4200,4400], [5376,"user",", the",4600,4800], [5849,"user"," north",5000,5200], [6059,"user"," beds",5200,5400],
  [6244,"user"," need",5400,5600], [6375,"user"," new",5600,5800], [7055,"user"," soil",6200,6400], [7251,"user"," ",6400,6600],
  [7398,"user",",b",6600,6800], [7804,"user","ecause the",7000,7200], [8264,"user"," old",7400,7600], [8452,"user"," soil",7600,7800],
  [8675,"user"," is",7800,8000], [8869,"user"," full",8000,8200], [9099,"user"," of",8200,8400], [9576,"voice","Okay.",8600,8800],
  [9724,"user"," stones",8800,9000], [9874,"user",".",9000,9200], [13657,"user"," Second",12800,13000], [13795,"user"," ",13000,13200],
  [14191,"user",", the",13400,13600], [14656,"user"," water",13800,14000], [14798,"user"," pump",14000,14200], [15232,"user"," makes a",14400,14600],
  [15382,"user"," loud",14600,14800], [15874,"user"," noise",15000,15200], [15975,"user",", and",15200,15400], [16456,"user"," somebody",15600,15800],
  [16660,"user"," should",15800,16000], [17045,"user"," look",16000,16200], [17189,"user"," at",16200,16400], [17190,"voice","Right.",16200,16400],
  [17318,"user"," it",16400,16600], [17385,"user",".",16600,16800], [21054,"user"," Third",20200,20400], [21480,"user"," ",20400,20600],
  [21754,"user",",",20800,21000], [21895,"user"," we",21000,21200], [22077,"user"," have",21200,21400], [22184,"user"," nine",21400,21600],
  [22662,"user"," boxes",21800,22000], [22774,"user"," of",22000,22200], [23319,"user"," tomato",22400,22600], [23851,"user"," seeds",22800,23000],
  [24170,"user"," in the",23000,23200], [24243,"voice","Got it",23200,23400], [24315,"user"," shed ",23400,23600], [24425,"voice",".",23400,23600],
  [24628,"user",".",23600,23800], [24918,"user"," And",24000,24200], [24989,"user"," they",24200,24400], [25634,"user"," expire",24800,25000],
  [25815,"user"," in",25000,25200], [26044,"user"," April",25200,25400], [26163,"user",".",25400,25600], [27048,"voice","Noted",26000,26200],
  [27183,"voice",".",26200,26400], [29835,"user"," Then",29000,29200], [30084,"user"," there",29200,29400], [30174,"user"," is the",29400,29600],
  [30851,"user"," fence ",30000,30200], [30989,"user",".",30200,30400], [31770,"user"," Two",31000,31200], [32255,"user"," boards",31400,31600],
  [32393,"user"," are",31600,31800], [32874,"user"," broken",32000,32200], [33364,"user"," near",32200,32400], [33761,"user"," the",32400,32600],
  [33950,"user"," gate",32600,32800], [33982,"voice","All right",32600,32800], [34030,"user"," ",32800,33000], [34036,"voice",".",32800,33000],
  [34180,"user",".",33000,33200], [37368,"user"," The",36400,36600], [37443,"user"," gate",36600,36800], [37885,"user"," also",37000,37200],
  [38111,"user"," needs",37200,37400], [38178,"user"," a new",37400,37600], [38685,"user"," lock",37800,38000], [38786,"user",",",38000,38200],
  [39525,"user"," because",38600,38800], [39666,"user"," the",38800,39000], [39874,"user"," old",39000,39200], [40051,"user"," one",39200,39400],
  [40191,"user"," is",39400,39600], [40644,"user"," rusty",39800,40000], [40775,"user"," and",40000,40200], [41808,"user"," sticks",40600,40800],
  [41817,"voice","Okay",40600,40800], [41961,"user",".",40800,41000], [41962,"voice",".",40800,41000], [45211,"user"," The",44200,44400],
  [45629,"user"," school",44600,44800], [45696,"user"," wants",44800,45000], [45871,"user"," to",45000,45200], [46045,"user"," visit",45200,45400],
  [46259,"user"," on",45400,45600], [46398,"user"," a",45600,45800], [46814,"user"," Tuesday",46000,46200], [47205,"user",".",46400,46600],
  [47648,"user"," So",46800,47000], [47784,"user"," please",47000,47200], [48272,"user"," keep",47400,47600], [48496,"user"," that",47600,47800],
  [48845,"user"," day",47800,48000], [49125,"user"," free",48000,48200], [49126,"voice","Tuesday",48000,48200], [49299,"user",".",48200,48400],
  [49305,"voice",", understood",48200,48400], [50003,"voice",".",48800,49000], [53171,"user"," Also",52200,52400], [53244,"user"," ",52400,52600],
  [53745,"user",", the",52800,53000], [53911,"user"," blue",53000,53200], [54288,"user"," wheel",53200,53400], [54318,"user","barrow",53400,53600],
  [54401,"user"," is",53600,53800], [54867,"user"," missing",54000,54200], [55015,"user"," ",54200,54400], [55544,"user",", and",54600,54800],
  [55653,"user"," I",54800,55000], [55867,"user"," think",55000,55200], [56011,"user"," the",55200,55400], [56417,"user"," neighbors",55600,55800],
  [56945,"user"," borrowed",56000,56200], [57339,"user"," it ",56200,56400], [57521,"user",".",56400,56600], [57522,"voice","I hear",56400,56600],
  [57751,"voice"," you",56600,56800], [58031,"voice",".",56800,57000], [60677,"user"," We",59800,60000], [60935,"user"," should",60000,60200],
  [61002,"user"," buy",60200,60400], [61438,"user"," six",60600,60800], [61790,"user"," pairs of",61000,61200], [62265,"user"," gloves",61400,61600],
  [62489,"user"," and",61600,61800], [62685,"user"," one",61800,62000], [62794,"user"," long",62000,62200], [63856,"user"," hose",62400,62600],
  [64075,"user"," ",62600,62800], [64076,"voice","All right",62600,62800], [64238,"user",".",62800,63000], [64240,"voice",".",62800,63000],
  [66998,"user"," And",66200,66400], [67664,"user"," finally",66800,67000], [67807,"user"," ",67000,67200], [68267,"user",", write",67400,67600],
  [68522,"user"," all",67600,67800], [68656,"user"," of",67800,68000], [68861,"user"," this",68000,68200], [69115,"user"," down",68200,68400],
  [69186,"user"," as a",68400,68600], [69688,"user"," list",68800,69000], [69911,"user"," and",69000,69200], [70090,"user"," call",69200,69400],
  [70190,"user"," it the",69400,69600], [70592,"user"," purple",69800,70000], [71114,"user"," list ",70200,70400], [71116,"handover","",70200],
  [71226,"user",".",70400,70600],
];
const ENDED_AT = 70716;

it("passes on a whole minute of talk although the voice nods all through it", () => {
  const transcript = new VoiceTranscript();
  const turns: { from: number; through: number }[] = [];
  for (const [at, who, delta, start_ms, end_ms] of PIECES) {
    if (who === "handover") {
      const turn = transcript.begin(start_ms, false);
      if (turn) turns.push(turn);
    } else transcript.add({ type: "session.input_transcript.delta", delta, start_ms, end_ms: end_ms!, event_id: String(at) + who }, who, at);
  }
  const said = PIECES.filter(([, who]) => who === "user").map(([, , delta]) => delta).join("").replace(/\s+/g, " ").trim();
  expect(said).toMatch(/^I want to tell you.*the purple list \.$/);
  const plain = (texts: string[]) => texts.join(" ").replace(/\s+/g, " ");
  expect(plain(transcript.pending(turns, true, ENDED_AT).requests.map(request => request.text))).toBe(said.replace(/ \.$/, ""));
  const lines = transcript.take(0);
  expect(plain(lines.filter(line => line.who === "user").map(line => line.text))).toBe(said);
  // No sentence is torn by a nod.
  for (const line of lines.filter(line => line.who === "user")) expect(line.text).toMatch(/\.$/);
  expect(lines.length).toBeGreaterThan(12);
});
